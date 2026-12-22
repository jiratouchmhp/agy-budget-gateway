/**
 * Pocket Studio Light adaptations of `token-monitor`'s core FinOps monitoring widgets,
 * focused strictly on Google Antigravity + 3-source Vertex AI Consumption Pay-As-You-Go telemetry.
 *
 * Design rules: crisp white `#ffffff` card surfaces, `#e7e9ef` hairlines, single-hue `--blue-1..5`
 * ramp + restrained semantic accents, tabular numerals, zero gimmicky animations.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  computeOhlcCandles,
  type ActivityEngagementSummary,
  type ActivityHeatmapDay,
  type AuthMethodBreakdownRow,
  type DailyLedgerRow,
  type DailyUsagePoint,
  type ModelUsageRow,
  type ReconciliationStatus,
  type TelemetrySourceHealth,
  type TelemetrySourceId,
  type TokenCostBreakdown,
  type TokenVelocitySummary,
} from '@agy/shared';
import { ChevronDown, ChevronRight, Database, Zap } from 'lucide-react';
import { cn } from '../../utils/cn';
import {
  formatDisplayCurrency,
  formatTokens as formatCompactNumber,
  isLocalDisplayCurrencyActive,
} from '../../utils/format';
import { AntigravityLogo, ModelVendorIcon } from '../icons/BrandIcons';

function formatUsd(usd: number | null | undefined, decimals?: number): string {
  return formatDisplayCurrency(usd, {
    decimals: isLocalDisplayCurrencyActive() ? undefined : decimals,
  });
}

function formatActiveDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (min < 60) return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

function formatFullInt(n: number): string {
  if (!Number.isFinite(n)) return '0';
  return Math.round(n).toLocaleString('en-US');
}

const SOURCE_LABELS: Record<TelemetrySourceId, string> = {
  all: 'All Unified',
  custom_logs: 'Gateway Logs',
  litellm: 'LiteLLM Native',
  antigravity_direct: 'Direct Vertex PAYG',
};

// ---------------------------------------------------------------------------
// 1b. TelemetryHealthPopover — Quiet 1-Button Source Health & Filter Popover
// ---------------------------------------------------------------------------

export function TelemetryHealthPopover({
  activeSource,
  onSelectSource,
  sourceHealth = [],
  customVsLitellmDriftPct,
  reconciliationStatus,
  onOpenTelemetrySettings,
}: {
  activeSource: TelemetrySourceId;
  onSelectSource: (source: TelemetrySourceId) => void;
  sourceHealth?: TelemetrySourceHealth[];
  customVsLitellmDriftPct?: number | null;
  reconciliationStatus?: ReconciliationStatus;
  onOpenTelemetrySettings?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const degradedCount = sourceHealth.filter((s) => s.status === 'degraded').length;
  const options: TelemetrySourceId[] = ['all', 'custom_logs', 'litellm', 'antigravity_direct'];
  const byId = new Map(sourceHealth.map((h) => [h.source, h]));

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        id="dashboard-telemetry-health-btn"
        data-testid="dashboard-telemetry-health-btn"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-9 items-center gap-2 rounded-lg border border-line bg-card px-2.5 text-[12.5px] font-medium text-mid transition-colors hover:border-border-strong hover:text-ink"
      >
        <span
          className={cn(
            'size-2 rounded-full',
            degradedCount > 0 ? 'bg-amber-500' : 'bg-positive',
          )}
        />
        <span className="text-ink">
          {activeSource === 'all' ? 'Unified PAYG' : SOURCE_LABELS[activeSource]}
        </span>
        <ChevronDown className="size-3.5 text-muted" strokeWidth={1.75} />
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="Telemetry sources and data health"
          className="absolute top-11 right-0 z-40 w-[330px] rounded-xl border border-line bg-card p-3.5 shadow-[var(--shadow-popover)]"
        >
          <div className="flex items-center justify-between gap-2 pb-2 border-b border-line">
            <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-ink">
              <Database className="size-3.5 text-plot" strokeWidth={1.75} />
              Vertex AI PAYG Telemetry
            </span>
            {customVsLitellmDriftPct !== null && customVsLitellmDriftPct !== undefined ? (
              <span
                className={cn(
                  'rounded px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-semibold',
                  Math.abs(customVsLitellmDriftPct) <= 2
                    ? 'bg-positive-soft text-positive'
                    : 'bg-status-alert-bg text-status-alert',
                )}
              >
                Drift {customVsLitellmDriftPct > 0 ? '+' : ''}
                {customVsLitellmDriftPct.toFixed(1)}%
              </span>
            ) : null}
          </div>

          <p className="mt-2 text-[11px] leading-relaxed text-muted">
            Consolidated view combines Gateway and Direct Vertex AI PAYG traffic without double-counting.
          </p>

          <div className="mt-2.5 space-y-1">
            {options.map((opt) => {
              const h = opt === 'all' ? undefined : byId.get(opt);
              const selected = activeSource === opt;
              const dotClass =
                opt === 'all'
                  ? 'bg-blue-4'
                  : h?.status === 'live'
                    ? 'bg-positive'
                    : h?.status === 'degraded'
                      ? 'bg-amber-500'
                      : 'bg-muted/40';
              return (
                <button
                  key={opt}
                  type="button"
                  data-testid={`source-tab-${opt}`}
                  onClick={() => {
                    onSelectSource(opt);
                    setOpen(false);
                  }}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors',
                    selected ? 'bg-well font-semibold text-ink' : 'text-mid hover:bg-paper hover:text-ink',
                  )}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <span className={cn('size-2 shrink-0 rounded-full', dotClass)} />
                    <span className="truncate">{SOURCE_LABELS[opt]}</span>
                  </span>
                  <span className="shrink-0 font-mono-tabular text-[11px] text-muted">
                    {opt === 'all'
                      ? 'Recommended'
                      : h?.status === 'live'
                        ? `${formatCompactNumber(h.totalTokens)} tok`
                        : h?.status === 'degraded'
                          ? 'Degraded'
                          : 'Unconfigured'}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="mt-2.5 flex items-center justify-between border-t border-line pt-2 text-[11px]">
            <span className="text-muted">
              GCP Billing:{' '}
              <strong className="font-medium text-ink">
                {reconciliationStatus === 'RECONCILED'
                  ? 'Reconciled'
                  : reconciliationStatus === 'RATE_DRIFT_REVIEW'
                    ? 'Drift review'
                    : reconciliationStatus === 'QUERY_FAILED'
                      ? 'Query failed'
                      : reconciliationStatus === 'PENDING_BILLING_EXPORT'
                        ? 'Pending lag'
                        : 'Not linked'}
              </strong>
            </span>
            {onOpenTelemetrySettings ? (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onOpenTelemetrySettings();
                }}
                className="font-medium text-plot hover:underline"
              >
                Configure →
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 1. SourceHealthStrip — 3-Source Vertex AI PAYG Switcher + Drift Indicator
// ---------------------------------------------------------------------------

export function SourceHealthStrip({
  activeSource,
  onSelectSource,
  sourceHealth = [],
  customVsLitellmDriftPct,
  compact = false,
}: {
  activeSource: TelemetrySourceId;
  onSelectSource: (source: TelemetrySourceId) => void;
  sourceHealth?: TelemetrySourceHealth[];
  customVsLitellmDriftPct?: number | null;
  compact?: boolean;
}) {
  const byId = new Map(sourceHealth.map((h) => [h.source, h]));
  const options: TelemetrySourceId[] = ['all', 'custom_logs', 'litellm', 'antigravity_direct'];

  const statusDot = (id: TelemetrySourceId) => {
    if (id === 'all') return 'bg-blue-4';
    const h = byId.get(id);
    if (!h) return 'bg-line';
    if (h.status === 'live') return 'bg-positive';
    if (h.status === 'degraded') return 'bg-amber-500';
    return 'bg-muted/50';
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-line bg-card px-3.5 py-2.5 shadow-[0_1px_3px_rgb(2_6_23/0.03)]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 pr-1 text-[12px] font-semibold text-ink">
          <AntigravityLogo size={16} />
          <span>Antigravity Telemetry</span>
        </span>
        <span className="hidden h-4 w-px bg-line sm:inline-block" />
        <div
          role="tablist"
          aria-label="Antigravity telemetry source"
          className="flex flex-wrap items-center gap-1 rounded-lg bg-well p-0.5"
        >
          {options.map((opt) => {
            const active = activeSource === opt;
            const h = opt === 'all' ? undefined : byId.get(opt);
            return (
              <button
                key={opt}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`source-tab-${opt}`}
                title={h?.note ?? 'Unified Gateway + Direct Vertex AI PAYG (zero double-counting)'}
                onClick={() => onSelectSource(opt)}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium transition-colors',
                  active
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                <span className={cn('size-1.5 rounded-full', statusDot(opt))} />
                <span>{SOURCE_LABELS[opt]}</span>
                {h && h.status === 'live' && h.totalTokens > 0 && !compact ? (
                  <span className="text-[11px] text-muted tabular-nums">
                    {formatCompactNumber(h.totalTokens)}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
        <span className="inline-flex items-center gap-1.5 rounded-md border border-blue-2/70 bg-blue-1/40 px-2 py-0.5 font-medium text-blue-5">
          Consumption PAYG · Vertex AI
        </span>
        {customVsLitellmDriftPct !== null && customVsLitellmDriftPct !== undefined ? (
          <span
            title="Reconciliation variance between Source 1 (Custom Gateway Logs) and Source 2 (LiteLLM Native API). All Unified never adds them together."
            className={cn(
              'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium tabular-nums',
              Math.abs(customVsLitellmDriftPct) <= 2
                ? 'border-positive/25 bg-positive-soft text-positive'
                : 'border-amber-300/70 bg-amber-50 text-amber-800',
            )}
          >
            Logs ↔ LiteLLM {customVsLitellmDriftPct > 0 ? '+' : ''}
            {customVsLitellmDriftPct.toFixed(1)}%
          </span>
        ) : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. TokenAnatomyHeroCard — `token-monitor` Band 1 Hero in Pocket Studio Light
// ---------------------------------------------------------------------------

export function TokenAnatomyHeroCard({
  tokenMix,
  totalRequests,
  activeUsersCount,
  activeSource,
  sourceHealth = [],
  engagement,
  rangeLabel,
}: {
  tokenMix?: TokenCostBreakdown;
  totalRequests: number;
  activeUsersCount?: number;
  activeSource: TelemetrySourceId;
  sourceHealth?: TelemetrySourceHealth[];
  engagement?: ActivityEngagementSummary;
  rangeLabel: string;
}) {
  const [ribbonMode, setRibbonMode] = useState<'tokens' | 'sources'>('tokens');

  const uncached = tokenMix?.uncachedInputTokens ?? 0;
  const cached = tokenMix?.cachedInputTokens ?? 0;
  const output = tokenMix?.outputTokens ?? 0;
  const thinking = tokenMix?.thinkingTokens ?? 0;
  const totalTokens = tokenMix?.totalTokens ?? uncached + cached + output + thinking;
  const totalUsd = tokenMix?.totalUsd ?? 0;
  const cacheHitPct = tokenMix?.cacheHitRatePct ?? 0;
  const cacheSavingsUsd = tokenMix?.cacheSavingsUsd ?? 0;
  const unpricedTokens = engagement?.unpricedTokens ?? 0;

  const gwHealth = sourceHealth.find((s) => s.source === 'custom_logs');
  const llHealth = sourceHealth.find((s) => s.source === 'litellm');
  const directHealth = sourceHealth.find((s) => s.source === 'antigravity_direct');

  const tokenSegments = [
    { key: 'input', label: 'Input', value: uncached, color: 'bg-blue-4', dot: 'bg-blue-4' },
    { key: 'cache', label: 'Cache read', value: cached, color: 'bg-blue-2', dot: 'bg-blue-2' },
    { key: 'output', label: 'Output', value: output, color: 'bg-blue-5', dot: 'bg-blue-5' },
    { key: 'thinking', label: 'Thinking', value: thinking, color: 'bg-blue-3', dot: 'bg-blue-3' },
  ];

  const gatewaySourceToks =
    activeSource === 'litellm'
      ? (llHealth?.totalTokens ?? 0)
      : (gwHealth?.totalTokens ?? 0) > 0
        ? (gwHealth?.totalTokens ?? 0)
        : (llHealth?.totalTokens ?? 0);
  const directSourceToks = directHealth?.totalTokens ?? 0;

  const sourceSegments = [
    {
      key: 'gateway',
      label: activeSource === 'litellm' ? 'LiteLLM Native' : 'Gateway Custom Logs',
      value: activeSource === 'antigravity_direct' ? 0 : gatewaySourceToks,
      color: 'bg-blue-5',
      dot: 'bg-blue-5',
    },
    {
      key: 'direct',
      label: 'Direct Vertex PAYG (WIF / Cloud ID)',
      value:
        activeSource === 'custom_logs' || activeSource === 'litellm' ? 0 : directSourceToks,
      color: 'bg-blue-3',
      dot: 'bg-blue-3',
    },
  ];

  const activeSegments = ribbonMode === 'tokens' ? tokenSegments : sourceSegments;
  const segmentSum = activeSegments.reduce((s, item) => s + item.value, 0);

  return (
    <article className="flex flex-col justify-between rounded-xl border border-line bg-card p-6 shadow-[0_2px_8px_rgb(2_6_23/0.05)]">
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[12.5px] font-medium text-mid">
            <AntigravityLogo size={17} />
            <span>Antigravity Consumption · {rangeLabel}</span>
            <span className="text-muted">·</span>
            <span className="text-ink">{SOURCE_LABELS[activeSource]}</span>
          </div>
          <div className="flex items-center gap-1 rounded-lg bg-well p-0.5 text-[11.5px] font-medium">
            <button
              type="button"
              onClick={() => setRibbonMode('tokens')}
              className={cn(
                'rounded-md px-2 py-0.5 transition-colors',
                ribbonMode === 'tokens' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
              )}
            >
              Token anatomy
            </button>
            <button
              type="button"
              onClick={() => setRibbonMode('sources')}
              className={cn(
                'rounded-md px-2 py-0.5 transition-colors',
                ribbonMode === 'sources' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
              )}
            >
              By source
            </button>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-baseline gap-2.5">
              <span className="text-[36px] leading-none font-bold tracking-[-0.03em] text-ink tabular-nums sm:text-[42px]">
                {formatFullInt(totalTokens)}
              </span>
              <span className="text-[14px] font-medium text-muted tabular-nums">
                tokens ({formatCompactNumber(totalTokens)})
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2.5 text-[14px]">
              <span className="font-semibold text-ink tabular-nums">
                {formatUsd(totalUsd, 2)} PAYG spend
              </span>
              {cacheSavingsUsd > 0 ? (
                <span className="rounded-md bg-positive-soft px-1.5 py-0.5 text-[12px] font-semibold text-positive tabular-nums">
                  {formatUsd(cacheSavingsUsd, 2)} cached saved
                </span>
              ) : null}
              {unpricedTokens > 0 ? (
                <span
                  title="Some tokens were served on a Vertex AI model ID not yet present in your pricing catalog; fallback rates applied."
                  className="rounded-md border border-amber-300/70 bg-amber-50 px-1.5 py-0.5 text-[11.5px] font-medium text-amber-800 tabular-nums"
                >
                  {formatCompactNumber(unpricedTokens)} uncatalogued tok
                </span>
              ) : null}
            </div>
          </div>

          <div className="flex items-center gap-6 border-t border-line/70 pt-3 sm:border-t-0 sm:pt-0">
            <div>
              <p className="text-[11px] font-medium tracking-wide text-muted uppercase">Requests</p>
              <p className="mt-0.5 text-[19px] font-semibold text-ink tabular-nums">
                {formatCompactNumber(totalRequests)}
              </p>
            </div>
            <div>
              <p
                className="text-[11px] font-medium tracking-wide text-muted uppercase"
                title="Sum of settled model inference latency across requests in this window"
              >
                Model response time
              </p>
              <p className="mt-0.5 text-[19px] font-semibold text-ink tabular-nums">
                {formatActiveDuration(engagement?.activeTimeMs ?? 0)}
              </p>
            </div>
            {activeUsersCount !== undefined ? (
              <div>
                <p className="text-[11px] font-medium tracking-wide text-muted uppercase">
                  Active devs
                </p>
                <p className="mt-0.5 text-[19px] font-semibold text-ink tabular-nums">
                  {formatFullInt(activeUsersCount)}
                </p>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {/* 6.5px Token Anatomy Ribbon */}
      <div className="mt-5">
        <div className="flex h-[7px] w-full gap-[3px] overflow-hidden rounded-full bg-well">
          {segmentSum > 0 ? (
            activeSegments.map((seg) =>
              seg.value > 0 ? (
                <div
                  key={seg.key}
                  title={`${seg.label}: ${formatFullInt(seg.value)} tokens (${((seg.value / segmentSum) * 100).toFixed(1)}%)`}
                  className={cn('h-full rounded-full transition-all', seg.color)}
                  style={{ width: `${Math.max(2, (seg.value / segmentSum) * 100)}%` }}
                />
              ) : null,
            )
          ) : (
            <div className="h-full w-full rounded-full bg-well" />
          )}
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[12px]">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-mid">
            {activeSegments.map((seg) => (
              <span key={seg.key} className="inline-flex items-center gap-1.5">
                <span className={cn('size-2 rounded-full', seg.dot)} />
                <span>{seg.label}</span>
                <span className="font-medium text-ink tabular-nums">
                  {formatCompactNumber(seg.value)}
                </span>
              </span>
            ))}
          </div>
          <span className="inline-flex items-center gap-1 font-semibold text-blue-5 tabular-nums">
            <Zap className="size-3.5" />
            <span>Cache hit {cacheHitPct.toFixed(1)}%</span>
          </span>
        </div>
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// 3. LiveVelocityCard — Clickable tok/s <-> TPM + Mini Sparkline + Top 3 Models
// ---------------------------------------------------------------------------

export function LiveVelocityCard({ velocity }: { velocity?: TokenVelocitySummary }) {
  const [unit, setUnit] = useState<'tps' | 'tpm'>('tps');

  const tps = velocity?.outputTokPerSec ?? 0;
  const tpm = velocity?.totalTokPerMin ?? 0;
  const spark = velocity?.sparkline ?? [];
  const topModels = velocity?.topModels ?? [];

  const sparkSvg = useMemo(() => {
    const W = 144;
    const H = 52;
    if (spark.length === 0) return null;
    const vals = spark.map((p) => (unit === 'tps' ? p.outputTokPerSec : p.totalTokPerMin));
    const maxVal = Math.max(1, ...vals);
    const step = spark.length > 1 ? W / (spark.length - 1) : W;
    const pts = vals.map((v, i) => ({
      x: spark.length > 1 ? i * step : W / 2,
      y: H - 5 - (v / maxVal) * (H - 12),
    }));
    const d = pts.reduce((acc, p, i) => {
      if (i === 0) return `M${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
      const prev = pts[i - 1];
      const mid = (prev.x + p.x) / 2;
      return `${acc} C${mid.toFixed(1)} ${prev.y.toFixed(1)} ${mid.toFixed(1)} ${p.y.toFixed(1)} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
    }, '');
    const last = pts[pts.length - 1];
    return { W, H, d, last };
  }, [spark, unit]);

  return (
    <article className="flex flex-col justify-between rounded-xl border border-line bg-card p-6 shadow-[0_2px_8px_rgb(2_6_23/0.05)]">
      <div>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[14px] font-semibold text-ink">Generation speed</h3>
          <button
            type="button"
            onClick={() => setUnit((u) => (u === 'tps' ? 'tpm' : 'tps'))}
            className="rounded-md border border-line bg-paper px-2 py-0.5 text-[11px] font-medium text-mid transition-colors hover:border-blue-3 hover:text-ink"
          >
            {unit === 'tps' ? 'Switch to tok/gen-min' : 'Switch to tok/s'}
          </button>
        </div>

        <div className="mt-3 flex items-end justify-between gap-3">
          <button
            type="button"
            onClick={() => setUnit((u) => (u === 'tps' ? 'tpm' : 'tps'))}
            className="group text-left"
            title="Model generation throughput computed over active inference time (distinct from wall-clock TPM rate limits)"
          >
            <div className="flex items-baseline gap-1.5">
              <span className="text-[32px] leading-none font-bold tracking-[-0.03em] text-ink tabular-nums group-hover:text-blue-5">
                {unit === 'tps' ? tps.toFixed(1) : formatCompactNumber(tpm)}
              </span>
              <span className="text-[13px] font-medium text-mid">
                {unit === 'tps' ? 'tok/s' : 'tok/gen-min'}
              </span>
            </div>
            <p className="mt-1.5 text-[12px] text-mid tabular-nums">
              {unit === 'tps'
                ? `${formatCompactNumber(tpm)} tok/gen-min`
                : `${tps.toFixed(1)} output tok/s`}
              {velocity && velocity.timedRequests > 0
                ? ` · ${formatCompactNumber(velocity.timedRequests)} timed req`
                : ''}
            </p>
          </button>

          {sparkSvg ? (
            <svg
              aria-hidden="true"
              viewBox={`0 0 ${sparkSvg.W} ${sparkSvg.H}`}
              className="h-[52px] w-[124px] shrink-0 overflow-visible"
            >
              <path
                d={sparkSvg.d}
                fill="none"
                stroke="var(--blue-4)"
                strokeWidth="2"
                strokeLinecap="round"
              />
              <circle
                cx={sparkSvg.last.x}
                cy={sparkSvg.last.y}
                r="3.5"
                fill="var(--blue-5)"
                stroke="var(--card)"
                strokeWidth="1.5"
              />
            </svg>
          ) : null}
        </div>
      </div>

      {/* Top 3 Active Models by Velocity */}
      <div className="mt-4 border-t border-line/80 pt-3">
        <p className="text-[11px] font-medium tracking-wide text-muted uppercase">
          Top model throughput
        </p>
        {topModels.length === 0 ? (
          <p className="mt-2 text-[12px] text-muted">
            No timed latency samples in this window yet.
          </p>
        ) : (
          <ul className="mt-2 space-y-1.5">
            {topModels.map((m) => (
              <li
                key={m.modelId}
                className="flex items-center justify-between gap-2 text-[12.5px]"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ModelVendorIcon modelId={m.modelId} provider={m.provider} size={13} withChip />
                  <span className="truncate font-medium text-ink">{m.displayName}</span>
                </span>
                <span className="shrink-0 font-mono text-[12px] font-medium text-mid tabular-nums">
                  {unit === 'tps'
                    ? `${m.outputTokPerSec.toFixed(1)} tok/s`
                    : `${formatCompactNumber(m.totalTokPerMin)} tok/gen-min`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// 4. ActivityHeatmapPanel — Rolling 90d 5-Level Grid + 6-Stat Engagement + Auth Split
// ---------------------------------------------------------------------------

const INTENSITY_CLASSES: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: 'bg-well',
  1: 'bg-blue-1',
  2: 'bg-blue-2',
  3: 'bg-blue-4',
  4: 'bg-blue-5',
};

export function ActivityHeatmapPanel({
  days = [],
  engagement,
  velocity,
  cacheHitRatePct = 0,
  authMethodBreakdown = [],
  timezone = 'UTC',
}: {
  days?: ActivityHeatmapDay[];
  engagement?: ActivityEngagementSummary;
  velocity?: TokenVelocitySummary;
  cacheHitRatePct?: number;
  authMethodBreakdown?: AuthMethodBreakdownRow[];
  timezone?: string;
}) {
  const [metric, setMetric] = useState<'tokens' | 'cost'>('tokens');
  const [hovered, setHovered] = useState<ActivityHeatmapDay | null>(null);

  // Arrange contiguous UTC dates into Sunday-top 7-row calendar columns
  const weeks = useMemo(() => {
    if (days.length === 0) return [] as Array<Array<ActivityHeatmapDay | null>>;
    const firstDow = new Date(`${days[0].date}T00:00:00.000Z`).getUTCDay();
    const padded: Array<ActivityHeatmapDay | null> = [
      ...Array.from({ length: firstDow }, () => null),
      ...days,
    ];
    const cols: Array<Array<ActivityHeatmapDay | null>> = [];
    for (let i = 0; i < padded.length; i += 7) {
      const col = padded.slice(i, i + 7);
      while (col.length < 7) col.push(null);
      cols.push(col);
    }
    return cols;
  }, [days]);

  const monthMarkers = useMemo(() => {
    const labels: Array<{ colIdx: number; label: string }> = [];
    let lastMonth = '';
    weeks.forEach((col, idx) => {
      const firstReal = col.find((d) => d !== null);
      if (!firstReal) return;
      const mKey = firstReal.date.slice(0, 7);
      if (mKey !== lastMonth) {
        lastMonth = mKey;
        const dt = new Date(`${firstReal.date}T00:00:00.000Z`);
        labels.push({
          colIdx: idx,
          label: dt.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' }),
        });
      }
    });
    return labels;
  }, [weeks]);

  return (
    <article className="rounded-xl border border-line bg-card p-6 shadow-[0_2px_8px_rgb(2_6_23/0.05)]">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-[16px] font-semibold text-ink">
            90-day Antigravity activity &amp; streaks
          </h3>
          <p className="mt-0.5 text-[12.5px] text-mid">
            {hovered
              ? `${hovered.date} · ${formatFullInt(hovered.tokens)} tokens · ${formatUsd(hovered.costUsd, 2)} · ${formatFullInt(hovered.requests)} req`
              : `Rolling daily intensity (${timezone}) across active Vertex AI PAYG telemetry sources`}
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1 rounded-lg bg-well p-0.5 text-[12px] font-medium">
            <button
              type="button"
              onClick={() => setMetric('tokens')}
              className={cn(
                'rounded-md px-2.5 py-1 transition-colors',
                metric === 'tokens' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
              )}
            >
              Tokens
            </button>
            <button
              type="button"
              onClick={() => setMetric('cost')}
              className={cn(
                'rounded-md px-2.5 py-1 transition-colors',
                metric === 'cost' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
              )}
            >
              Cost
            </button>
          </div>
          <div className="hidden items-center gap-1 text-[11px] text-muted sm:flex">
            <span>Less</span>
            {([0, 1, 2, 3, 4] as const).map((lvl) => (
              <span key={lvl} className={cn('size-2.5 rounded-[3px]', INTENSITY_CLASSES[lvl])} />
            ))}
            <span>More</span>
          </div>
        </div>
      </div>

      {/* Calendar Grid */}
      <div className="mt-4 overflow-x-auto pb-1">
        <div className="inline-block min-w-full">
          <div className="mb-1.5 flex gap-[4px] pl-7 text-[11px] text-muted">
            {weeks.map((_, idx) => {
              const marker = monthMarkers.find((m) => m.colIdx === idx);
              return (
                <span key={idx} className="w-[15px] shrink-0 text-left">
                  {marker?.label ?? ''}
                </span>
              );
            })}
          </div>
          <div className="flex items-start gap-2">
            <div className="grid grid-rows-7 gap-[4px] pt-[1px] text-[10px] leading-[15px] text-muted">
              <span>Sun</span>
              <span className="opacity-0">Mon</span>
              <span>Tue</span>
              <span className="opacity-0">Wed</span>
              <span>Thu</span>
              <span className="opacity-0">Fri</span>
              <span>Sat</span>
            </div>
            <div className="flex gap-[4px]">
              {weeks.map((col, ci) => (
                <div key={ci} className="grid grid-rows-7 gap-[4px]">
                  {col.map((cell, ri) =>
                    cell ? (
                      <button
                        key={cell.date}
                        type="button"
                        onMouseEnter={() => setHovered(cell)}
                        onMouseLeave={() => setHovered(null)}
                        onFocus={() => setHovered(cell)}
                        onBlur={() => setHovered(null)}
                        aria-label={`${cell.date}: ${formatFullInt(cell.tokens)} tokens, ${formatUsd(cell.costUsd, 2)}`}
                        className={cn(
                          'size-[15px] rounded-[3.5px] transition-transform hover:scale-110 focus:outline-2 focus:outline-blue-4',
                          INTENSITY_CLASSES[
                            metric === 'tokens' ? cell.tokenIntensity : cell.costIntensity
                          ],
                        )}
                      />
                    ) : (
                      <span key={`empty-${ci}-${ri}`} className="size-[15px]" />
                    ),
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* 6-Stat Engagement Strip */}
      <div className="mt-5 grid grid-cols-2 gap-3 border-t border-line pt-4 sm:grid-cols-3 lg:grid-cols-6">
        <div>
          <p className="text-[11px] font-medium text-muted">Active days</p>
          <p className="mt-0.5 text-[15px] font-semibold text-ink tabular-nums">
            {engagement?.activeDays ?? 0}
            <span className="text-[12px] font-normal text-muted">
              /{engagement?.windowDays ?? 90}d
            </span>
          </p>
        </div>
        <div>
          <p className="text-[11px] font-medium text-muted">Current streak</p>
          <p className="mt-0.5 text-[15px] font-semibold text-ink tabular-nums">
            {engagement?.currentStreak ?? 0}d{' '}
            <span className="text-[11.5px] font-normal text-muted">
              (best {engagement?.longestStreak ?? 0}d)
            </span>
          </p>
        </div>
        <div>
          <p className="text-[11px] font-medium text-muted">Peak day</p>
          <p className="mt-0.5 text-[15px] font-semibold text-ink tabular-nums">
            {formatCompactNumber(engagement?.peakDayTokens ?? 0)}
            {engagement?.peakDayDate ? (
              <span className="ml-1 text-[11px] font-normal text-muted">
                {engagement.peakDayDate.slice(5)}
              </span>
            ) : null}
          </p>
        </div>
        <div>
          <p className="text-[11px] font-medium text-muted">Top model</p>
          <p className="mt-0.5 flex items-center gap-1.5 truncate text-[14px] font-semibold text-ink">
            {engagement?.favoriteModelId ? (
              <>
                <ModelVendorIcon modelId={engagement.favoriteModelId} size={13} />
                <span className="truncate">{engagement.favoriteModelName}</span>
              </>
            ) : (
              <span className="text-muted">—</span>
            )}
          </p>
        </div>
        <div>
          <p className="text-[11px] font-medium text-muted">Avg velocity</p>
          <p className="mt-0.5 text-[15px] font-semibold text-ink tabular-nums">
            {(velocity?.outputTokPerSec ?? 0).toFixed(1)} tok/s
          </p>
        </div>
        <div>
          <p className="text-[11px] font-medium text-muted">Cache hit rate</p>
          <p className="mt-0.5 text-[15px] font-semibold text-blue-5 tabular-nums">
            {cacheHitRatePct.toFixed(1)}%
          </p>
        </div>
      </div>

      {/* Auth Path Attribution Strip (Gateway Key vs Direct Cloud Identity vs Direct BYOID WIF) */}
      {authMethodBreakdown.length > 0 ? (
        <div className="mt-4 grid grid-cols-1 gap-2.5 border-t border-line/80 pt-4 md:grid-cols-3">
          {authMethodBreakdown.map((row) => (
            <div
              key={row.authMethod}
              className="flex items-center justify-between gap-3 rounded-lg border border-line bg-paper/70 px-3 py-2"
            >
              <div className="min-w-0">
                <p className="truncate text-[12px] font-medium text-ink">{row.label}</p>
                <p className="text-[11px] text-muted tabular-nums">
                  {formatFullInt(row.users)} dev{row.users === 1 ? '' : 's'} ·{' '}
                  {formatCompactNumber(row.totalTokens)} tok
                </p>
              </div>
              <div className="shrink-0 text-right">
                <p className="text-[13px] font-semibold text-ink tabular-nums">
                  {formatUsd(row.totalUsd, 2)}
                </p>
                <p className="text-[11px] text-mid tabular-nums">{row.sharePct.toFixed(1)}%</p>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </article>
  );
}

// ---------------------------------------------------------------------------
// 5. TrendsBarOrKlinePanel + DailyBreakdownLedger (`dashboard-trends.png` in Light)
// ---------------------------------------------------------------------------

export function TrendsBarOrKlinePanel({
  dailySeries = [],
  dailyLedger = [],
  timezone = 'UTC',
}: {
  dailySeries?: DailyUsagePoint[];
  dailyLedger?: DailyLedgerRow[];
  timezone?: string;
}) {
  const [chartMode, setChartMode] = useState<'bars' | 'kline'>('bars');
  const [metric, setMetric] = useState<'tokens' | 'cost'>('tokens');
  const [stackBy, setStackBy] = useState<'token_type' | 'source'>('token_type');

  const ledgerByDate = useMemo(
    () => new Map(dailyLedger.map((r) => [r.date, r])),
    [dailyLedger],
  );

  const seriesData = useMemo(() => {
    if (dailySeries.length > 0) {
      return dailySeries.map((d) => {
        const ld = ledgerByDate.get(d.date);
        return {
          date: d.date,
          tokens: d.totalTokens,
          cost: d.totalUsd,
          uncachedIn: d.uncachedInputTokens,
          cachedIn: d.cachedInputTokens,
          output: d.outputTokens,
          thinking: d.thinkingTokens,
          inUsd: d.inputCostUsd,
          cachedUsd: d.cachedInputCostUsd,
          outUsd: d.outputCostUsd,
          thinkUsd: d.thinkingCostUsd,
          gwTok:
            (ld?.bySourceTokens.custom_logs ?? 0) + (ld?.bySourceTokens.litellm ?? 0),
          directTok: ld?.bySourceTokens.antigravity_direct ?? 0,
          gwUsd: (ld?.bySourceUsd.custom_logs ?? 0) + (ld?.bySourceUsd.litellm ?? 0),
          directUsd: ld?.bySourceUsd.antigravity_direct ?? 0,
        };
      });
    }
    return dailyLedger.map((ld) => ({
      date: ld.date,
      tokens: ld.tokens,
      cost: ld.costUsd,
      uncachedIn: ld.tokens,
      cachedIn: 0,
      output: 0,
      thinking: 0,
      inUsd: ld.costUsd,
      cachedUsd: 0,
      outUsd: 0,
      thinkUsd: 0,
      gwTok: ld.bySourceTokens.custom_logs + ld.bySourceTokens.litellm,
      directTok: ld.bySourceTokens.antigravity_direct,
      gwUsd: ld.bySourceUsd.custom_logs + ld.bySourceUsd.litellm,
      directUsd: ld.bySourceUsd.antigravity_direct,
    }));
  }, [dailySeries, dailyLedger, ledgerByDate]);

  const candles = useMemo(() => {
    const bucketDays = seriesData.length > 20 ? 3 : seriesData.length > 10 ? 2 : 1;
    return computeOhlcCandles(
      seriesData.map((d) => ({ date: d.date, value: metric === 'tokens' ? d.tokens : d.cost })),
      bucketDays,
    );
  }, [seriesData, metric]);

  const maxBar = Math.max(
    1,
    ...seriesData.map((d) => (metric === 'tokens' ? d.tokens : d.cost)),
  );
  const maxCandle = Math.max(1, ...candles.map((c) => c.high));

  const canShowKline = seriesData.length >= 3;
  const effectiveChartMode: 'bars' | 'kline' =
    chartMode === 'kline' && canShowKline ? 'kline' : 'bars';

  const recentLedger = useMemo(() => [...dailyLedger].reverse().slice(0, 14), [dailyLedger]);

  return (
    <div className="space-y-4">
      <article className="rounded-xl border border-line bg-card p-6 shadow-[0_2px_8px_rgb(2_6_23/0.05)]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-[16px] font-semibold text-ink">
              {effectiveChartMode === 'bars'
                ? 'Daily consumption trend'
                : 'Burn-rate volatility (K-Line OHLC)'}
            </h3>
            <p className="mt-0.5 text-[12.5px] text-mid">
              {effectiveChartMode === 'bars'
                ? stackBy === 'token_type'
                  ? 'Stacked by input, cached read, output, and thinking tokens'
                  : 'Stacked by Gateway PAYG vs Direct Vertex AI PAYG (WIF / Cloud Identity)'
                : 'Multi-day open / high / low / close range showing usage acceleration or cooldown'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[12px] font-medium">
            <div className="flex items-center gap-0.5 rounded-lg bg-well p-0.5">
              <button
                type="button"
                onClick={() => setChartMode('bars')}
                className={cn(
                  'rounded-md px-2.5 py-1 transition-colors',
                  effectiveChartMode === 'bars' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
                )}
              >
                Bars
              </button>
              <button
                type="button"
                disabled={!canShowKline}
                title={canShowKline ? 'View OHLC volatility candles' : 'Requires at least 3 days of data'}
                onClick={() => setChartMode('kline')}
                className={cn(
                  'rounded-md px-2.5 py-1 transition-colors disabled:cursor-not-allowed disabled:opacity-45',
                  effectiveChartMode === 'kline' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
                )}
              >
                K-Line
              </button>
            </div>

            <div className="flex items-center gap-0.5 rounded-lg bg-well p-0.5">
              <button
                type="button"
                onClick={() => setMetric('tokens')}
                className={cn(
                  'rounded-md px-2.5 py-1 transition-colors',
                  metric === 'tokens' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
                )}
              >
                Tokens
              </button>
              <button
                type="button"
                onClick={() => setMetric('cost')}
                className={cn(
                  'rounded-md px-2.5 py-1 transition-colors',
                  metric === 'cost' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
                )}
              >
                Cost
              </button>
            </div>

            {effectiveChartMode === 'bars' ? (
              <div className="flex items-center gap-0.5 rounded-lg bg-well p-0.5">
                <button
                  type="button"
                  onClick={() => setStackBy('token_type')}
                  className={cn(
                    'rounded-md px-2.5 py-1 transition-colors',
                    stackBy === 'token_type' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
                  )}
                >
                  By token
                </button>
                <button
                  type="button"
                  onClick={() => setStackBy('source')}
                  className={cn(
                    'rounded-md px-2.5 py-1 transition-colors',
                    stackBy === 'source' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
                  )}
                >
                  By source
                </button>
              </div>
            ) : null}
          </div>
        </div>

        {/* Chart Body */}
        {seriesData.length === 0 ? (
          <div className="mt-6 flex h-[180px] items-center justify-center rounded-lg border border-dashed border-line bg-paper text-[13px] text-muted">
            No consumption recorded for this scope and source yet.
          </div>
        ) : effectiveChartMode === 'bars' ? (
          <div className="mt-5">
            <div className="flex h-[188px] items-end gap-1.5 border-b border-line pb-1">
              {seriesData.map((d) => {
                const val = metric === 'tokens' ? d.tokens : d.cost;
                const totalPct = val > 0 ? Math.max(3, (val / maxBar) * 100) : 0;
                const parts =
                  stackBy === 'token_type'
                    ? metric === 'tokens'
                      ? [
                          { label: 'Input', v: d.uncachedIn, cls: 'bg-blue-4' },
                          { label: 'Cache', v: d.cachedIn, cls: 'bg-blue-2' },
                          { label: 'Output', v: d.output, cls: 'bg-blue-5' },
                          { label: 'Thinking', v: d.thinking, cls: 'bg-blue-3' },
                        ]
                      : [
                          { label: 'Input', v: d.inUsd, cls: 'bg-blue-4' },
                          { label: 'Cache', v: d.cachedUsd, cls: 'bg-blue-2' },
                          { label: 'Output', v: d.outUsd, cls: 'bg-blue-5' },
                          { label: 'Thinking', v: d.thinkUsd, cls: 'bg-blue-3' },
                        ]
                    : metric === 'tokens'
                      ? [
                          { label: 'Gateway PAYG', v: d.gwTok, cls: 'bg-blue-5' },
                          { label: 'Direct PAYG', v: d.directTok, cls: 'bg-blue-2' },
                        ]
                      : [
                          { label: 'Gateway PAYG', v: d.gwUsd, cls: 'bg-blue-5' },
                          { label: 'Direct PAYG', v: d.directUsd, cls: 'bg-blue-2' },
                        ];
                const partSum = parts.reduce((s, p) => s + p.v, 0) || 1;
                return (
                  <div
                    key={d.date}
                    title={`${d.date}: ${formatFullInt(d.tokens)} tok · ${formatUsd(d.cost, 2)}`}
                    className="group flex h-full flex-1 flex-col justify-end"
                  >
                    <div
                      className="mx-auto flex w-full max-w-[56px] flex-col-reverse overflow-hidden rounded-t-[6px] transition-opacity group-hover:opacity-85"
                      style={{ height: `${totalPct}%` }}
                    >
                      {parts.map((p) =>
                        p.v > 0 ? (
                          <div
                            key={p.label}
                            className={cn('w-full', p.cls)}
                            style={{ height: `${(p.v / partSum) * 100}%` }}
                          />
                        ) : null,
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="mt-2 flex justify-between text-[11px] text-muted tabular-nums">
              <span>{seriesData[0]?.date.slice(5)}</span>
              {seriesData.length > 4 ? (
                <span>{seriesData[Math.floor(seriesData.length / 2)]?.date.slice(5)}</span>
              ) : null}
              <span>{seriesData[seriesData.length - 1]?.date.slice(5)}</span>
            </div>
          </div>
        ) : (
          <div className="mt-5">
            <div className="flex h-[188px] items-end gap-3 border-b border-line px-2 pb-1">
              {candles.map((c) => {
                const highPct = Math.max(4, (c.high / maxCandle) * 100);
                const lowPct = Math.max(0, (c.low / maxCandle) * 100);
                const bodyTop = Math.max(c.open, c.close);
                const bodyBot = Math.min(c.open, c.close);
                const bodyTopPct = Math.max(2, (bodyTop / maxCandle) * 100);
                const bodyBotPct = Math.max(0, (bodyBot / maxCandle) * 100);
                const bodyH = Math.max(4, bodyTopPct - bodyBotPct);
                return (
                  <div
                    key={c.startDate}
                    title={`${c.bucketLabel} — Open: ${metric === 'tokens' ? formatCompactNumber(c.open) : formatUsd(c.open, 2)}, High: ${metric === 'tokens' ? formatCompactNumber(c.high) : formatUsd(c.high, 2)}, Low: ${metric === 'tokens' ? formatCompactNumber(c.low) : formatUsd(c.low, 2)}, Close: ${metric === 'tokens' ? formatCompactNumber(c.close) : formatUsd(c.close, 2)}`}
                    className="relative flex h-full flex-1 flex-col items-center justify-end"
                  >
                    {/* High-Low Wick */}
                    <span
                      className={cn(
                        'absolute w-[2px] rounded-full',
                        c.up ? 'bg-blue-4' : 'bg-mid/60',
                      )}
                      style={{
                        bottom: `${lowPct}%`,
                        height: `${Math.max(3, highPct - lowPct)}%`,
                      }}
                    />
                    {/* Open-Close Body */}
                    <span
                      className={cn(
                        'absolute w-full max-w-[26px] rounded-[4px] border',
                        c.up
                          ? 'border-blue-5 bg-blue-4/90'
                          : 'border-blue-3 bg-blue-1',
                      )}
                      style={{
                        bottom: `${bodyBotPct}%`,
                        height: `${bodyH}%`,
                      }}
                    />
                  </div>
                );
              })}
            </div>
            <div className="mt-2 flex justify-between gap-2 text-[11px] text-muted tabular-nums">
              {candles.map((c) => (
                <span key={c.startDate} className="flex-1 truncate text-center">
                  {c.bucketLabel}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Compact Legend */}
        <div className="mt-3 flex flex-wrap items-center gap-4 text-[11.5px] text-mid">
          {effectiveChartMode === 'kline' ? (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2.5 rounded-[3px] bg-blue-4" />
                Rising burn (Close ≥ Open)
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2.5 rounded-[3px] border border-blue-3 bg-blue-1" />
                Cooling burn (Close &lt; Open)
              </span>
            </>
          ) : stackBy === 'token_type' ? (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2.5 rounded-[3px] bg-blue-4" />
                Input
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2.5 rounded-[3px] bg-blue-2" />
                Cache read
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2.5 rounded-[3px] bg-blue-5" />
                Output
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2.5 rounded-[3px] bg-blue-3" />
                Thinking
              </span>
            </>
          ) : (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2.5 rounded-[3px] bg-blue-5" />
                Gateway PAYG (Custom Logs / LiteLLM)
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2.5 rounded-[3px] bg-blue-2" />
                Direct Vertex AI PAYG (Cloud Identity / WIF)
              </span>
            </>
          )}
        </div>
      </article>

      {/* Daily Breakdown Ledger */}
      {recentLedger.length > 0 ? (
        <article className="overflow-hidden rounded-xl border border-line bg-card shadow-[0_2px_8px_rgb(2_6_23/0.05)]">
          <div className="flex items-center justify-between border-b border-line px-6 py-4">
            <div>
              <h3 className="text-[15px] font-semibold text-ink">Daily breakdown</h3>
              <p className="text-[12px] text-mid">
                Day-over-day Antigravity consumption ledger with primary model &amp; source attribution
              </p>
            </div>
            <span className="text-[12px] text-muted tabular-nums">
              {recentLedger.length} day{recentLedger.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px]">
              <thead className="border-b border-line bg-paper text-[11.5px] font-medium text-muted">
                <tr>
                  <th className="px-6 py-2.5">Date ({timezone})</th>
                  <th className="px-4 py-2.5">Top model</th>
                  <th className="px-4 py-2.5">Primary source</th>
                  <th className="px-4 py-2.5 text-right">Requests</th>
                  <th className="px-4 py-2.5 text-right">Cache hit</th>
                  <th className="px-4 py-2.5 text-right">Tokens</th>
                  <th className="px-4 py-2.5 text-right">PAYG cost</th>
                  <th className="px-6 py-2.5 text-right">DoD Δ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/80">
                {recentLedger.map((row) => (
                  <tr key={row.date} className="hover:bg-paper/60">
                    <td className="px-6 py-2.5 font-mono text-[12.5px] font-medium text-ink tabular-nums">
                      {row.date}
                    </td>
                    <td className="px-4 py-2.5">
                      {row.topModelId ? (
                        <span className="inline-flex items-center gap-2 font-medium text-ink">
                          <ModelVendorIcon
                            modelId={row.topModelId}
                            provider={row.topModelProvider}
                            size={13}
                          />
                          <span className="truncate max-w-[180px]">{row.topModelName}</span>
                        </span>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5">
                      <span className="rounded-md border border-line bg-paper px-2 py-0.5 text-[11.5px] font-medium text-mid">
                        {SOURCE_LABELS[row.topSource]}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right text-mid tabular-nums">
                      {formatFullInt(row.requests)}
                    </td>
                    <td className="px-4 py-2.5 text-right text-mid tabular-nums">
                      {row.cacheHitRatePct.toFixed(1)}%
                    </td>
                    <td className="px-4 py-2.5 text-right font-medium text-ink tabular-nums">
                      {formatCompactNumber(row.tokens)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-semibold text-ink tabular-nums">
                      {formatUsd(row.costUsd, 2)}
                    </td>
                    <td className="px-6 py-2.5 text-right tabular-nums">
                      {row.deltaPct === null ? (
                        <span className="text-muted">—</span>
                      ) : (
                        <span
                          className={cn(
                            'rounded-md px-1.5 py-0.5 text-[11.5px] font-semibold',
                            row.deltaPct <= 0
                              ? 'bg-positive-soft text-positive'
                              : 'bg-blue-1/70 text-blue-5',
                          )}
                        >
                          {row.deltaPct > 0 ? '+' : ''}
                          {row.deltaPct.toFixed(1)}%
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </article>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 6. ExpandableModelAttributionList (`models-view.png` in Pocket Studio Light)
// ---------------------------------------------------------------------------

export function ExpandableModelAttributionList({
  models = [],
}: {
  models?: ModelUsageRow[];
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const maxSpend = Math.max(0.0001, ...models.map((m) => m.totalUsd));

  return (
    <article className="overflow-hidden rounded-xl border border-line bg-card shadow-[0_2px_8px_rgb(2_6_23/0.05)]">
      <div className="flex items-center justify-between border-b border-line px-6 py-4">
        <div>
          <h3 className="text-[16px] font-semibold text-ink">Model attribution (Vertex AI PAYG)</h3>
          <p className="mt-0.5 text-[12.5px] text-mid">
            Click any model row to expand input cache hit/miss, output, and thinking token economics
          </p>
        </div>
        <span className="text-[12px] text-muted tabular-nums">
          {models.length} active model{models.length === 1 ? '' : 's'}
        </span>
      </div>

      {models.length === 0 ? (
        <div className="px-6 py-10 text-center text-[13px] text-muted">
          No model consumption recorded for the selected scope and telemetry source.
        </div>
      ) : (
        <div className="divide-y divide-line/80">
          {models.map((m) => {
            const isOpen = expandedId === m.modelId;
            const barPct = Math.max(3, Math.round((m.totalUsd / maxSpend) * 100));
            const cacheMissPct = Number(Math.max(0, 100 - m.cacheHitRatePct).toFixed(1));
            return (
              <div key={m.modelId}>
                <button
                  type="button"
                  onClick={() => setExpandedId(isOpen ? null : m.modelId)}
                  aria-expanded={isOpen}
                  className="flex w-full items-center gap-4 px-6 py-3.5 text-left transition-colors hover:bg-paper/70"
                >
                  <span className="text-muted">
                    {isOpen ? (
                      <ChevronDown className="size-4" />
                    ) : (
                      <ChevronRight className="size-4" />
                    )}
                  </span>
                  <ModelVendorIcon modelId={m.modelId} provider={m.provider} size={16} withChip />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13.5px] font-semibold text-ink">
                        {m.displayName}
                      </span>
                      <span className="text-[12px] text-mid tabular-nums">
                        {formatCompactNumber(m.totalTokens)} tok · {formatFullInt(m.requestCount)} req
                      </span>
                    </div>
                    <div className="mt-1.5 flex items-center gap-3">
                      <div className="h-[6px] flex-1 overflow-hidden rounded-full bg-well">
                        <div
                          className="h-full rounded-full bg-blue-4"
                          style={{ width: `${barPct}%` }}
                        />
                      </div>
                      <span className="w-11 text-right text-[11.5px] text-muted tabular-nums">
                        {m.sharePct.toFixed(1)}%
                      </span>
                    </div>
                  </div>
                  <div className="w-24 shrink-0 text-right">
                    <p className="text-[14px] font-semibold text-ink tabular-nums">
                      {formatUsd(m.totalUsd, 2)}
                    </p>
                    <p className="text-[11px] text-blue-5 tabular-nums">
                      {m.cacheHitRatePct.toFixed(0)}% cached
                    </p>
                  </div>
                </button>

                {isOpen ? (
                  <div className="grid grid-cols-2 gap-3 border-t border-line/70 bg-paper/70 px-6 py-4 text-[12.5px] sm:grid-cols-5">
                    <div>
                      <p className="text-[11px] font-medium text-muted">
                        Input (Cache hit · {m.cacheHitRatePct.toFixed(1)}%)
                      </p>
                      <p className="mt-0.5 font-semibold text-ink tabular-nums">
                        {formatFullInt(m.cachedInputTokens)} tok
                      </p>
                      <p className="text-[11.5px] text-mid tabular-nums">
                        {formatUsd(m.cachedInputCostUsd, 4)}
                      </p>
                    </div>
                    <div>
                      <p className="text-[11px] font-medium text-muted">
                        Input (Cache miss · {cacheMissPct.toFixed(1)}%)
                      </p>
                      <p className="mt-0.5 font-semibold text-ink tabular-nums">
                        {formatFullInt(m.uncachedInputTokens)} tok
                      </p>
                      <p className="text-[11.5px] text-mid tabular-nums">
                        {formatUsd(m.inputCostUsd, 4)}
                      </p>
                    </div>
                    <div>
                      <p className="text-[11px] font-medium text-muted">Output tokens</p>
                      <p className="mt-0.5 font-semibold text-ink tabular-nums">
                        {formatFullInt(m.outputTokens)} tok
                      </p>
                      <p className="text-[11.5px] text-mid tabular-nums">
                        {formatUsd(m.outputCostUsd, 4)}
                      </p>
                    </div>
                    <div>
                      <p className="text-[11px] font-medium text-muted">Thinking tokens</p>
                      <p className="mt-0.5 font-semibold text-ink tabular-nums">
                        {formatFullInt(m.thinkingTokens)} tok
                      </p>
                      <p className="text-[11.5px] text-mid tabular-nums">
                        {formatUsd(m.thinkingCostUsd, 4)}
                      </p>
                    </div>
                    <div>
                      <p className="text-[11px] font-medium text-muted">FinOps savings</p>
                      <p className="mt-0.5 font-semibold text-positive tabular-nums">
                        {formatUsd(m.cacheSavingsUsd + m.downgradeSavingsUsd, 2)}
                      </p>
                      <p className="text-[11px] text-muted tabular-nums">
                        Cache {formatUsd(m.cacheSavingsUsd, 2)} · 90% dg{' '}
                        {formatUsd(m.downgradeSavingsUsd, 2)}
                      </p>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </article>
  );
}
