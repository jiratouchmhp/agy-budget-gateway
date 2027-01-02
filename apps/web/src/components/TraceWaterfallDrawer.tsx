import { useEffect, useState } from 'react';
import { describeSlowestStep, type TraceDetailResponse, type TraceSpan } from '@agy/shared';
import {
  ChevronRight,
  Clock,
  Database,
  ExternalLink,
  FileText,
  Globe,
  KeyRound,
  ListTree,
  ShieldCheck,
  Sparkles,
  Timer,
  Wallet,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { getTraceDetail } from '../api/client';
import { cn } from '../utils/cn';
import { formatLatency } from '../utils/format';
import { EXTERNAL_LINK_REL, safeHttpUrl } from '../utils/url';
import { SlideOverDrawer } from './SlideOverDrawer';
import { Legend, SplitBar } from './ui/Bars';
import { Finding } from './ui/Card';
import { Chip, IconTile } from './ui/Chip';
import { NEUTRAL_COLOR, SERIES_COLORS } from './ui/colors';
import { EmptyArt } from './ui/EmptyArt';
import { FactList, LoadError, Skeleton } from './ui/Page';
import type { Tone } from './ui/tones';

interface TraceWaterfallDrawerProps {
  traceId: string | null;
  preloadedSpans?: TraceSpan[];
  onClose: () => void;
}

const STEP: Record<TraceSpan['status'], { color: string; tone: Tone; label: string }> = {
  ok: { color: 'var(--viz-1)', tone: 'good', label: 'OK' },
  warning: { color: 'var(--warn-fill)', tone: 'warn', label: 'Warning' },
  error: { color: 'var(--bad-fill)', tone: 'bad', label: 'Failed' },
};

function stepIcon(name: string): LucideIcon {
  if (name.startsWith('execute_tool')) return Wrench;
  if (/auth|sign/i.test(name)) return KeyRound;
  if (/budget/i.test(name)) return Wallet;
  if (/armor/i.test(name)) return ShieldCheck;
  if (/vertex|model|stream/i.test(name)) return Sparkles;
  return Globe;
}

/** The steps right under the request itself, with the time that no step explains. */
function timeSplit(spans: readonly TraceSpan[], totalMs: number) {
  const ids = new Set(spans.map((s) => s.spanId));
  const tops = spans.filter((s) => !s.parentSpanId || !ids.has(s.parentSpanId));
  const isWrapper =
    tops.length === 1 &&
    spans.length > 1 &&
    (tops[0].name === 'agy.gateway.request' || tops[0].durationMs >= totalMs * 0.9);
  const steps = isWrapper ? spans.filter((s) => s.parentSpanId === tops[0].spanId) : spans;
  const parts = steps
    .filter((s) => s.durationMs > 0)
    .sort((a, b) => a.startOffsetMs - b.startOffsetMs)
    .map((s, i) => ({ id: s.spanId, label: getSpanDisplayName(s.name), value: s.durationMs, color: (SERIES_COLORS[i] ?? NEUTRAL_COLOR) as string }));
  const known = parts.reduce((a, p) => a + p.value, 0);
  // Steps that ran at the same time do not add up to the request, so they are not shown as parts of it.
  if (parts.length < 2 || known > totalMs * 1.02) return null;
  const rest = totalMs - known;
  if (rest > totalMs * 0.01) parts.push({ id: 'rest', label: 'Overhead', value: rest, color: NEUTRAL_COLOR });
  return parts.map((p) => ({ ...p, display: formatLatency(p.value) }));
}

function getServiceDisplayName(service: string): string {
  switch (service) {
    case 'agy-gateway':
      return 'Gateway';
    case 'budget-engine':
      return 'Budget check';
    case 'gcp-model-armor':
      return 'Safety filter';
    case 'vertex-model-garden':
    case 'vertex-ai':
      return 'Model endpoint';
    case 'tool-runtime':
    case 'agy-tool-runtime':
      return 'Tool runtime';
    default:
      return service.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }
}

const ATTRIBUTE_LABELS: Record<string, string> = {
  'auth.mechanism': 'Sign-in method',
  'enduser.id': 'User',
  'enduser.email': 'Email',
  'gen_ai.system': 'Provider',
  'gen_ai.request.model': 'Requested model',
  'gen_ai.response.model': 'Served model',
  'gen_ai.usage.input_tokens': 'Input tokens',
  'gen_ai.usage.output_tokens': 'Output tokens',
  'gen_ai.usage.cached_input_tokens': 'Cached tokens',
  'http.status_code': 'Response status',
  'budget.action': 'Budget decision',
  'budget.decision': 'Budget decision',
  'budget.utilization_pct': 'Limit used',
  'model_armor.verdict': 'Safety check',
  'model_armor.action': 'Safety action',
  'tool.name': 'Tool',
  'tool.category': 'Tool category',
  'tool.status': 'Tool result',
  'mcp.server': 'MCP server',
  request_id: 'Request ID',
  user_id: 'User',
  bu_id: 'Business unit',
  team_id: 'Team',
};

function formatAttributeLabel(key: string): string {
  if (ATTRIBUTE_LABELS[key]) return ATTRIBUTE_LABELS[key];
  if (key.includes('sha256') || key.includes('virtual_key')) return 'Key fingerprint';
  return key
    .replace(/^(gen_ai|agy|http|gcp)\./i, '')
    .replace(/[._-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function formatAttributeValue(key: string, value: unknown): string {
  const str = String(value);
  if (key === 'auth.mechanism') {
    if (str === 'virtual_key' || str === 'virtual_key_sha256') return 'Virtual key';
    if (str === 'citizen_dpop' || str === 'phase2_broker') return 'Secure device sign-in';
    if (str === 'mtls_cert') return 'Device certificate';
  }
  return str;
}

function getTraceSource(source: TraceDetailResponse['source']): string {
  switch (source) {
    case 'cloud_trace':
      return 'Cloud Trace';
    case 'bigquery_measured':
      return 'Measured';
    case 'bigquery_estimated':
      return 'Estimated';
    case 'bigquery':
      return 'Audit archive';
    case 'sql':
      return 'Recorded log';
    default:
      return 'Live session';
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
  const parts = trace ? timeSplit(trace.spans, totalMs) : null;
  const finding = parts ? describeSlowestStep(parts, totalMs) : null;
  const spanDepths = trace ? computeSpanDepthMap(trace.spans) : new Map<string, number>();
  const safeCloudLoggingUrl = safeHttpUrl(trace?.cloudLoggingUrl);
  const safeCloudTraceUrl = safeHttpUrl(trace?.cloudTraceUrl);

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
          {safeCloudLoggingUrl ? (
            <a
              href={safeCloudLoggingUrl}
              target="_blank"
              rel={EXTERNAL_LINK_REL}
              id="btn-open-cloud-logging-footer"
              data-testid="btn-open-cloud-logging"
              className="ledger-btn-secondary"
            >
              <FileText className="size-3.5" aria-hidden="true" />
              Open in Cloud Logging
            </a>
          ) : null}
          {safeCloudTraceUrl ? (
            <a
              href={safeCloudTraceUrl}
              target="_blank"
              rel={EXTERNAL_LINK_REL}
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
        <div className="space-y-5">
          <dl className="grid grid-cols-3 gap-2.5">
            {[
              { icon: Timer, label: 'Total time', value: formatLatency(trace.totalDurationMs) },
              { icon: ListTree, label: 'Steps', value: String(trace.spans.length) },
              { icon: trace.source === 'cloud_trace' ? Clock : Database, label: 'Source', value: getTraceSource(trace.source) },
            ].map((f) => (
              <div key={f.label} className="flex min-w-0 items-center gap-2.5 rounded-2xl border border-line bg-card p-3 shadow-[var(--elevation-card)]">
                <IconTile icon={f.icon} className="max-sm:hidden" />
                <div className="min-w-0">
                  <dt className="text-caption text-mid">{f.label}</dt>
                  <dd className="truncate font-mono-tabular text-body font-semibold text-secondary-ink" title={f.value}>
                    {f.value}
                  </dd>
                </div>
              </div>
            ))}
          </dl>

          {parts ? (
            <section aria-label="Latency breakdown" className="rounded-2xl border border-line bg-card p-4 shadow-[var(--elevation-card)]">
              <h3 className="text-body font-semibold text-secondary-ink">Latency breakdown</h3>
              {finding ? <Finding text={finding} /> : null}
              <SplitBar className="mt-3.5" height={26} label="Time by step" parts={parts} />
              <Legend className="mt-3" items={parts} />
            </section>
          ) : null}

          <section aria-label="Steps" className="overflow-hidden rounded-2xl border border-line bg-card shadow-[var(--elevation-card)]">
            <div className="grid grid-cols-12 gap-2 border-b border-line bg-head px-3.5 py-2 text-caption font-medium text-mid">
              <div className="col-span-5">Step</div>
              <div className="col-span-7 flex justify-between pr-[74px] font-mono-tabular">
                <span>0</span>
                <span>{formatLatency(Math.round(totalMs / 2))}</span>
                <span>{formatLatency(totalMs)}</span>
              </div>
            </div>

            <ul className="divide-y divide-line">
              {trace.spans.map((span, i) => {
                const left = Math.min(98, (span.startOffsetMs / totalMs) * 100);
                const width = Math.max(1.5, Math.min(100 - left, (span.durationMs / totalMs) * 100));
                const open = expandedSpanId === span.spanId;
                const details = Object.entries(span.attributes ?? {});
                const depth = spanDepths.get(span.spanId) ?? 0;
                const step = STEP[span.status] ?? STEP.ok;
                return (
                  <li key={span.spanId}>
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => setExpandedSpanId(open ? null : span.spanId)}
                      className="grid w-full grid-cols-12 items-center gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-row-hover focus-visible:-outline-offset-2"
                    >
                      <span className="col-span-5 flex min-w-0 items-center gap-2" style={{ paddingLeft: depth * 10 }}>
                        <ChevronRight className={cn('size-3.5 shrink-0 text-muted transition-transform duration-200', open && 'rotate-90')} aria-hidden="true" />
                        <IconTile icon={stepIcon(span.name)} tone={span.status === 'ok' ? 'blue' : step.tone} size="sm" className="max-sm:hidden" />
                        <span className="min-w-0">
                          <span title={span.name} className="block truncate text-small font-semibold text-ink">
                            {getSpanDisplayName(span.name)}
                          </span>
                          <span title={span.service} className="block truncate text-caption text-muted">
                            {span.name.startsWith('execute_tool') ? `Tool · ${getServiceDisplayName(span.service)}` : getServiceDisplayName(span.service)}
                          </span>
                        </span>
                      </span>
                      <span className="col-span-7 flex items-center gap-2.5">
                        <span className="relative h-5 flex-1 rounded-md bg-well">
                          {[25, 50, 75].map((at) => (
                            <span key={at} style={{ left: `${at}%` }} className="absolute inset-y-0 w-px bg-line" />
                          ))}
                          <span
                            style={{ left: `${left}%`, width: `${width}%`, background: step.color, animationDelay: `${Math.min(i, 10) * 40}ms` }}
                            className="anim-grow-x absolute inset-y-1 rounded-[4px]"
                          />
                        </span>
                        <span className="w-16 shrink-0 text-right font-mono-tabular text-caption font-medium text-mid">{formatLatency(span.durationMs)}</span>
                      </span>
                    </button>

                    {open ? (
                      <div className="anim-fade border-t border-line bg-paper px-4 py-3">
                        <div className="mb-2 flex items-center justify-between">
                          <span className="text-caption font-medium text-mid">Details</span>
                          <Chip tone={step.tone}>{step.label}</Chip>
                        </div>
                        {details.length > 0 ? (
                          <dl className="divide-y divide-line">
                            {details.map(([name, value]) => {
                              const prettyVal = formatAttributeValue(name, value);
                              return (
                                <div key={name} className="flex items-baseline justify-between gap-4 py-1.5 text-caption">
                                  <dt title={name} className="shrink-0 text-muted">
                                    {formatAttributeLabel(name)}
                                  </dt>
                                  <dd title={prettyVal} className="min-w-0 truncate text-right font-mono-tabular font-medium text-ink">
                                    {prettyVal}
                                  </dd>
                                </div>
                              );
                            })}
                          </dl>
                        ) : (
                          <p className="text-small text-muted">No extra details recorded.</p>
                        )}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>

          <FactList
            items={[
              { label: 'Trace ID', value: <span className="inline-block max-w-[280px] truncate align-bottom font-code text-small font-medium" title={trace.traceId}>{trace.traceId}</span> },
              { label: 'Request ID', value: <span className="inline-block max-w-[280px] truncate align-bottom font-code text-small font-medium" title={trace.requestId}>{trace.requestId}</span> },
            ]}
          />
        </div>
      ) : (
        <EmptyArt scene="list" title="No trace spans recorded for this request" />
      )}
    </SlideOverDrawer>
  );
}
