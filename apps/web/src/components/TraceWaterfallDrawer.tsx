import { useEffect, useState } from 'react';
import type { TraceDetailResponse, TraceSpan } from '@agy/shared';
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
} from 'lucide-react';
import { getTraceDetail } from '../api/client';
import { formatLatency } from '../utils/format';
import { SlideOverDrawer } from './SlideOverDrawer';
import { StatusTag } from './StatusTag';
import { FactList, LoadError, Skeleton } from './ui/Page';

interface TraceWaterfallDrawerProps {
  traceId: string | null;
  preloadedSpans?: TraceSpan[];
  onClose: () => void;
}

const SPAN_BAR_COLOR: Record<TraceSpan['status'], string> = {
  ok: 'bg-blue-4',
  warning: 'bg-status-downgraded',
  error: 'bg-status-blocked',
};

const SPAN_NODE_DOT: Record<TraceSpan['status'], string> = {
  ok: 'bg-positive-fill',
  warning: 'bg-status-downgraded',
  error: 'bg-status-blocked',
};

function getTraceSourceBadge(source: TraceDetailResponse['source']): {
  label: string;
  tone: 'healthy' | 'cobalt' | 'alert' | 'neutral';
} {
  switch (source) {
    case 'cloud_trace':
      return { label: 'Cloud Trace', tone: 'healthy' };
    case 'bigquery_measured':
      return { label: 'Measured telemetry', tone: 'cobalt' };
    case 'bigquery_estimated':
      return { label: 'Estimated timing', tone: 'alert' };
    case 'bigquery':
      return { label: 'BigQuery', tone: 'neutral' };
    case 'sql':
      return { label: 'Recorded log', tone: 'neutral' };
    default:
      return { label: 'Live session', tone: 'neutral' };
  }
}

function getSpanDisplayName(name: string): string {
  switch (name) {
    case 'agy.gateway.request':
      return 'Gateway request';
    case 'gateway_auth':
      return 'Sign-in check';
    case 'redis_budget_check':
    case 'agy.budget.check':
      return 'Budget check';
    case 'model_armor_scan':
    case 'agy.model_armor.scan':
      return 'Model Armor scan';
    case 'vertex_ai_stream':
      return 'Model response';
    default:
      if (name.startsWith('execute_tool ')) {
        return name.slice('execute_tool '.length);
      }
      return name;
  }
}

function getSpanStatusLabel(status: TraceSpan['status']): string {
  switch (status) {
    case 'error':
      return 'Failed';
    case 'warning':
      return 'Warning';
    case 'ok':
    default:
      return 'OK';
  }
}

function computeSpanDepthMap(spans: TraceSpan[]): Map<string, number> {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const memo = new Map<string, number>();
  const getDepth = (spanId: string, seen = new Set<string>()): number => {
    const cached = memo.get(spanId);
    if (cached !== undefined) return cached;
    if (seen.has(spanId)) return 0;
    seen.add(spanId);
    const sp = byId.get(spanId);
    if (!sp?.parentSpanId || !byId.has(sp.parentSpanId)) {
      memo.set(spanId, 0);
      return 0;
    }
    const d = Math.min(4, getDepth(sp.parentSpanId, seen) + 1);
    memo.set(spanId, d);
    return d;
  };
  for (const sp of spans) {
    getDepth(sp.spanId);
  }
  return memo;
}

export function TraceWaterfallDrawer({
  traceId,
  preloadedSpans,
  onClose,
}: TraceWaterfallDrawerProps) {
  const [trace, setTrace] = useState<TraceDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedSpanId, setExpandedSpanId] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (!traceId) {
      setTrace(null);
      setExpandedSpanId(null);
      setError(null);
      return;
    }

    let cancelled = false;
    const hasPreloaded = Boolean(preloadedSpans && preloadedSpans.length > 0);

    if (hasPreloaded && preloadedSpans) {
      const totalDurationMs = Math.max(
        1,
        ...preloadedSpans.map((s) => s.startOffsetMs + s.durationMs),
      );
      setTrace({
        traceId,
        requestId: String(preloadedSpans[0]?.attributes?.request_id ?? traceId),
        totalDurationMs,
        spans: preloadedSpans,
      });
      setExpandedSpanId(preloadedSpans[0]?.spanId ?? null);
      setError(null);
      setLoading(false);

      getTraceDetail(traceId)
        .then((res) => {
          if (cancelled) return;
          setTrace(res);
          if (res.spans.length > 0) {
            setExpandedSpanId((prev) => prev ?? res.spans[0].spanId);
          }
        })
        .catch(() => {
          // Keep preloaded spans cleanly
        });

      return () => {
        cancelled = true;
      };
    }

    setLoading(true);
    setError(null);
    getTraceDetail(traceId)
      .then((res) => {
        if (cancelled) return;
        setTrace(res);
        setExpandedSpanId(res.spans[0]?.spanId ?? null);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Unable to load request timeline');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [traceId, preloadedSpans, reloadTick]);

  const totalMs = Math.max(trace?.totalDurationMs ?? 1, 1);
  const sourceBadge = getTraceSourceBadge(trace?.source);
  const spanDepths = trace ? computeSpanDepthMap(trace.spans) : new Map<string, number>();

  return (
    <SlideOverDrawer
      open={traceId !== null}
      onClose={onClose}
      title="Request timeline"
      subtitle={traceId ? `Trace ${traceId}` : undefined}
      widthClass="max-w-2xl"
      testId="trace-waterfall-drawer"
      footer={
        <>
          {trace?.cloudLoggingUrl ? (
            <a
              href={trace.cloudLoggingUrl}
              target="_blank"
              rel="noopener noreferrer"
              id="btn-open-cloud-logging-footer"
              data-testid="btn-open-cloud-logging"
              className="ledger-btn-secondary"
            >
              <FileText className="size-3.5" aria-hidden="true" />
              Open in Cloud Logging
            </a>
          ) : null}
          {trace?.cloudTraceUrl ? (
            <a
              href={trace.cloudTraceUrl}
              target="_blank"
              rel="noopener noreferrer"
              id="btn-open-cloud-trace-footer"
              data-testid="btn-open-cloud-trace"
              className="ledger-btn-secondary"
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              Open in Cloud Trace
            </a>
          ) : null}
          <button type="button" onClick={onClose} className="ledger-btn-secondary">
            Close
          </button>
        </>
      }
    >
      {loading ? (
        <div className="space-y-3 py-2" aria-busy="true">
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : error ? (
        <LoadError
          what="Request timeline"
          detail={error}
          onRetry={() => setReloadTick((n) => n + 1)}
        />
      ) : trace && trace.spans.length > 0 ? (
        <div className="space-y-6">
          <FactList
            items={[
              {
                label: 'Timing source',
                value: <StatusTag label={sourceBadge.label} tone={sourceBadge.tone} />,
              },
              {
                label: 'Total duration',
                value: formatLatency(trace.totalDurationMs),
              },
              {
                label: 'Steps recorded',
                value: String(trace.spans.length),
              },
              {
                label: 'Trace ID',
                value: (
                  <span
                    title={trace.traceId}
                    className="inline-block max-w-[280px] truncate align-bottom font-code text-small font-medium text-ink"
                  >
                    {trace.traceId}
                  </span>
                ),
              },
              {
                label: 'Request ID',
                value: (
                  <span
                    title={trace.requestId}
                    className="inline-block max-w-[280px] truncate align-bottom font-code text-small font-medium text-mid"
                  >
                    {trace.requestId}
                  </span>
                ),
              },
            ]}
          />

          <div className="overflow-hidden rounded-xl border border-line bg-card">
            <div className="grid grid-cols-12 border-b border-line bg-paper px-3.5 py-2 text-caption font-medium text-muted">
              <div className="col-span-5 pl-5">Step</div>
              <div className="col-span-7 flex justify-between font-mono-tabular">
                <span>0ms</span>
                <span>{formatLatency(Math.round(totalMs * 0.5))}</span>
                <span>{formatLatency(totalMs)}</span>
              </div>
            </div>

            <div className="divide-y divide-line">
              {trace.spans.map((span, idx) => {
                const leftPct = Math.min(98, (span.startOffsetMs / totalMs) * 100);
                const widthPct = Math.max(
                  2.5,
                  Math.min(100 - leftPct, (span.durationMs / totalMs) * 100),
                );
                const isExpanded = expandedSpanId === span.spanId;
                const attrEntries = Object.entries(span.attributes ?? {});
                const depth = spanDepths.get(span.spanId) ?? 0;
                const isFirst = idx === 0;
                const isLast = idx === trace.spans.length - 1;

                return (
                  <div key={span.spanId} className="relative bg-card">
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() => setExpandedSpanId(isExpanded ? null : span.spanId)}
                      className="grid w-full grid-cols-12 items-center gap-2 px-3.5 py-3 text-left transition-colors hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-plot/40"
                    >
                      <div className="relative col-span-5 flex min-w-0 items-center gap-2">
                        <div
                          aria-hidden="true"
                          className="relative flex w-4 shrink-0 flex-col items-center self-stretch"
                        >
                          {!isFirst ? (
                            <span className="absolute -top-3 bottom-1/2 w-px bg-line" />
                          ) : null}
                          {!isLast || isExpanded ? (
                            <span className="absolute top-1/2 -bottom-3 w-px bg-line" />
                          ) : null}
                          <span
                            className={`relative z-10 my-auto h-2.5 w-2.5 rounded-full ring-2 ring-card ${SPAN_NODE_DOT[span.status]}`}
                          />
                        </div>

                        <div
                          className="flex min-w-0 flex-1 items-center gap-1.5"
                          style={{ paddingLeft: depth > 0 ? `${depth * 10}px` : undefined }}
                        >
                          {isExpanded ? (
                            <ChevronDown
                              className="size-3.5 shrink-0 text-muted"
                              aria-hidden="true"
                            />
                          ) : (
                            <ChevronRight
                              className="size-3.5 shrink-0 text-muted"
                              aria-hidden="true"
                            />
                          )}
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <p
                                title={span.name}
                                className="truncate text-small font-semibold text-ink"
                              >
                                {getSpanDisplayName(span.name)}
                              </p>
                              {span.name.startsWith('execute_tool') ? (
                                <span className="shrink-0 rounded bg-accent-subtle px-1.5 py-0 text-caption font-medium text-plot">
                                  Tool
                                </span>
                              ) : null}
                            </div>
                            <p title={span.service} className="truncate text-caption text-muted">
                              {span.service}
                            </p>
                          </div>
                        </div>
                      </div>

                      <div className="col-span-7 flex items-center gap-2.5">
                        <div className="relative h-5 flex-1 rounded bg-well">
                          <span className="pointer-events-none absolute top-0 bottom-0 left-1/4 w-px bg-line/70" />
                          <span className="pointer-events-none absolute top-0 bottom-0 left-1/2 w-px bg-line/70" />
                          <span className="pointer-events-none absolute top-0 bottom-0 left-3/4 w-px bg-line/70" />
                          <div
                            style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                            className={`absolute top-1 bottom-1 rounded-sm ${SPAN_BAR_COLOR[span.status]}`}
                          />
                        </div>
                        <span className="w-16 shrink-0 text-right font-mono-tabular text-caption font-medium text-mid">
                          {formatLatency(span.durationMs)}
                        </span>
                      </div>
                    </button>

                    {isExpanded ? (
                      <div className="relative border-t border-line/70 bg-paper/75 py-3 pr-4 pl-10">
                        {!isLast ? (
                          <span
                            aria-hidden="true"
                            className="absolute top-0 bottom-0 left-[21px] w-px bg-line"
                          />
                        ) : null}
                        <div className="mb-2 flex items-center justify-between">
                          <span className="text-caption font-medium text-mid">
                            Details
                          </span>
                          <StatusTag
                            label={getSpanStatusLabel(span.status)}
                            tone={
                              span.status === 'error'
                                ? 'blocked'
                                : span.status === 'warning'
                                  ? 'downgraded'
                                  : 'healthy'
                            }
                          />
                        </div>
                        {attrEntries.length > 0 ? (
                          <dl className="divide-y divide-line/60">
                            {attrEntries.map(([k, v]) => (
                              <div
                                key={k}
                                className="flex items-baseline justify-between gap-4 py-1.5 text-caption"
                              >
                                <dt title={k} className="shrink-0 font-code text-muted">
                                  {k}
                                </dt>
                                <dd
                                  title={String(v)}
                                  className="min-w-0 truncate text-right font-code font-medium text-ink"
                                >
                                  {String(v)}
                                </dd>
                              </div>
                            ))}
                          </dl>
                        ) : (
                          <p className="text-small text-muted">No extra details recorded.</p>
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ) : (
        <p className="py-8 text-center text-body text-muted">
          No timeline steps were recorded for this request.
        </p>
      )}
    </SlideOverDrawer>
  );
}
