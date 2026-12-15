import { useEffect, useState } from 'react';
import type { TraceDetailResponse, TraceSpan } from '@agy/shared';
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Database,
  ExternalLink,
  FileText,
  Layers,
} from 'lucide-react';
import { getTraceDetail } from '../api/client';
import { formatLatency } from '../utils/format';
import { SlideOverDrawer } from './SlideOverDrawer';
import { StatusTag } from './StatusTag';

interface TraceWaterfallDrawerProps {
  traceId: string | null;
  preloadedSpans?: TraceSpan[];
  onClose: () => void;
}

const SPAN_BAR_COLOR: Record<TraceSpan['status'], string> = {
  ok: 'bg-blue-4 hatch',
  warning: 'bg-status-downgraded hatch',
  error: 'bg-status-blocked hatch',
};

function getTraceSourceBadge(source: TraceDetailResponse['source']): {
  label: string;
  tone: 'healthy' | 'cobalt' | 'alert' | 'neutral';
} {
  switch (source) {
    case 'cloud_trace':
      return { label: 'LIVE CLOUD TRACE', tone: 'healthy' };
    case 'bigquery_measured':
      return { label: 'MEASURED BIGQUERY', tone: 'cobalt' };
    case 'bigquery_estimated':
      return { label: 'ESTIMATED (LEGACY)', tone: 'alert' };
    case 'bigquery':
      return { label: 'BIGQUERY TELEMETRY', tone: 'neutral' };
    case 'sql':
      return { label: 'SQL LEDGER', tone: 'neutral' };
    default:
      return { label: 'LIVE SESSION', tone: 'neutral' };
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

      // Quietly enrich with backend trace (e.g. Cloud Trace URL & BigQuery spans) if available
      getTraceDetail(traceId)
        .then((res) => {
          if (cancelled) return;
          setTrace(res);
          if (res.spans.length > 0) {
            setExpandedSpanId((prev) => prev ?? res.spans[0].spanId);
          }
        })
        .catch(() => {
          // Keep preloaded spans cleanly with zero error state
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
        setError(err instanceof Error ? err.message : 'Unable to fetch OTel trace');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [traceId, preloadedSpans]);

  const totalMs = Math.max(trace?.totalDurationMs ?? 1, 1);
  const sourceBadge = getTraceSourceBadge(trace?.source);
  const spanDepths = trace ? computeSpanDepthMap(trace.spans) : new Map<string, number>();

  return (
    <SlideOverDrawer
      open={traceId !== null}
      onClose={onClose}
      title="OpenTelemetry Request Waterfall"
      subtitle={traceId ? `Trace ID: ${traceId}` : undefined}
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
              <FileText className="h-3.5 w-3.5" />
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
              className="ledger-btn-primary"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Open in Google Cloud Trace
            </a>
          ) : null}
          <button type="button" onClick={onClose} className="ledger-btn-secondary">
            Close
          </button>
        </>
      }
    >
      {loading ? (
        <div className="space-y-3 py-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-12 animate-pulse rounded-md bg-surface-subtle" />
          ))}
        </div>
      ) : error ? (
        <div className="rounded-lg border border-status-blocked-border bg-status-blocked-bg p-4 text-xs text-status-blocked">
          {error}
        </div>
      ) : trace && trace.spans.length > 0 ? (
        <div className="space-y-5">
          {/* Trace Source & Cloud Trace / Cloud Logging External Links Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border bg-surface-subtle/55 px-3.5 py-2.5 text-xs">
            <div className="flex items-center gap-2">
              <Database className="h-3.5 w-3.5 text-accent" />
              <span className="font-medium text-ink-secondary">Telemetry Source:</span>
              <StatusTag label={sourceBadge.label} tone={sourceBadge.tone} mono />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {trace.cloudLoggingUrl ? (
                <a
                  href={trace.cloudLoggingUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink-secondary transition-colors hover:border-accent hover:text-accent"
                >
                  <FileText className="h-3 w-3" />
                  Cloud Logging
                </a>
              ) : null}
              {trace.cloudTraceUrl ? (
                <a
                  href={trace.cloudTraceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1 text-[11.5px] font-medium text-accent transition-colors hover:border-accent hover:bg-accent-subtle/60"
                >
                  <ExternalLink className="h-3 w-3" />
                  Cloud Trace
                </a>
              ) : null}
            </div>
          </div>

          {/* Summary Metadata Bar */}
          <div className="grid grid-cols-3 divide-x divide-border rounded-lg border border-border bg-surface-subtle/60">
            <div className="p-3">
              <p className="text-[10.5px] font-semibold tracking-wider text-ink-muted uppercase">
                Total Duration
              </p>
              <p className="mt-1 flex items-center gap-1.5 font-mono-tabular text-sm font-semibold text-ink-primary">
                <Clock className="h-3.5 w-3.5 text-accent" />
                {formatLatency(trace.totalDurationMs)}
              </p>
            </div>
            <div className="p-3">
              <p className="text-[10.5px] font-semibold tracking-wider text-ink-muted uppercase">
                Spans Captured
              </p>
              <p className="mt-1 flex items-center gap-1.5 font-mono-tabular text-sm font-semibold text-ink-primary">
                <Layers className="h-3.5 w-3.5 text-ink-muted" />
                {trace.spans.length}
              </p>
            </div>
            <div className="p-3">
              <p className="text-[10.5px] font-semibold tracking-wider text-ink-muted uppercase">
                Request ID
              </p>
              <p
                title={trace.requestId}
                className="mt-1 truncate font-mono-tabular text-xs font-medium text-ink-primary"
              >
                {trace.requestId}
              </p>
            </div>
          </div>

          {/* Millisecond Ruler Header */}
          <div className="overflow-hidden rounded-lg border border-border bg-surface">
            <div className="grid grid-cols-12 border-b border-border bg-surface-subtle px-3.5 py-2 text-[10.5px] font-semibold tracking-wider text-ink-muted uppercase">
              <div className="col-span-5">Span / Service</div>
              <div className="col-span-7 flex justify-between font-mono-tabular">
                <span>0ms</span>
                <span>{formatLatency(Math.round(totalMs * 0.25))}</span>
                <span>{formatLatency(Math.round(totalMs * 0.5))}</span>
                <span>{formatLatency(Math.round(totalMs * 0.75))}</span>
                <span>{formatLatency(totalMs)}</span>
              </div>
            </div>

            <div className="divide-y divide-border">
              {trace.spans.map((span) => {
                const leftPct = Math.min(98, (span.startOffsetMs / totalMs) * 100);
                const widthPct = Math.max(
                  2.5,
                  Math.min(100 - leftPct, (span.durationMs / totalMs) * 100),
                );
                const isExpanded = expandedSpanId === span.spanId;
                const attrEntries = Object.entries(span.attributes ?? {});
                const depth = spanDepths.get(span.spanId) ?? 0;

                return (
                  <div key={span.spanId} className="bg-surface">
                    <button
                      type="button"
                      onClick={() => setExpandedSpanId(isExpanded ? null : span.spanId)}
                      className="grid w-full grid-cols-12 items-center gap-2 px-3.5 py-3 text-left transition-colors hover:bg-surface-hover"
                    >
                      <div
                        className="col-span-5 flex min-w-0 items-center gap-1.5"
                        style={{ paddingLeft: depth > 0 ? `${depth * 12}px` : undefined }}
                      >
                        {isExpanded ? (
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
                        )}
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <p className="truncate font-mono-tabular text-xs font-semibold text-ink-primary">
                              {span.name}
                            </p>
                            {span.name.startsWith('execute_tool') ? (
                              <span className="shrink-0 rounded bg-blue-1/70 px-1 py-0 font-mono-tabular text-[9.5px] font-semibold text-blue-5">
                                TOOL
                              </span>
                            ) : null}
                          </div>
                          <p className="truncate text-[11px] text-ink-muted">{span.service}</p>
                        </div>
                      </div>

                      <div className="col-span-7 flex items-center gap-2.5">
                        <div className="relative h-5 flex-1 rounded bg-surface-subtle">
                          {/* Subtle quarter-grid reference lines */}
                          <span className="pointer-events-none absolute top-0 bottom-0 left-1/4 w-px bg-border/60" />
                          <span className="pointer-events-none absolute top-0 bottom-0 left-1/2 w-px bg-border/60" />
                          <span className="pointer-events-none absolute top-0 bottom-0 left-3/4 w-px bg-border/60" />
                          <div
                            style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                            className={`absolute top-1 bottom-1 rounded-sm ${SPAN_BAR_COLOR[span.status]}`}
                          />
                        </div>
                        <span className="w-14 shrink-0 text-right font-mono-tabular text-[11px] font-medium text-ink-secondary">
                          {formatLatency(span.durationMs)}
                        </span>
                      </div>
                    </button>

                    {isExpanded ? (
                      <div className="border-t border-border/70 bg-surface-subtle/40 px-4 py-3">
                        <div className="mb-2 flex items-center justify-between">
                          <span className="text-[11px] font-semibold text-ink-secondary">
                            Span Attributes
                          </span>
                          <StatusTag
                            label={span.status.toUpperCase()}
                            tone={
                              span.status === 'error'
                                ? 'blocked'
                                : span.status === 'warning'
                                  ? 'downgraded'
                                  : 'healthy'
                            }
                            mono
                          />
                        </div>
                        {attrEntries.length > 0 ? (
                          <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-2">
                            {attrEntries.map(([k, v]) => (
                              <div
                                key={k}
                                className="flex items-baseline justify-between gap-2 border-b border-border/50 pb-1 text-[11.5px]"
                              >
                                <dt className="truncate font-mono-tabular text-ink-muted">{k}</dt>
                                <dd className="truncate font-mono-tabular font-medium text-ink-primary">
                                  {String(v)}
                                </dd>
                              </div>
                            ))}
                          </dl>
                        ) : (
                          <p className="text-xs text-ink-muted">No span attributes recorded.</p>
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
        <p className="py-8 text-center text-xs text-ink-muted">
          No OpenTelemetry spans found for this trace.
        </p>
      )}
    </SlideOverDrawer>
  );
}
