import type React from 'react';
import type { DailyUsagePoint, DisplayCurrency } from '@agy/shared';
import {
  Bar as RechartsBar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis as RechartsXAxis,
  YAxis as RechartsYAxis,
} from 'recharts';
import {
  formatDisplayCurrency,
  formatShortDate,
  formatTokens,
  formatUsdSubtitle,
  isLocalDisplayCurrencyActive,
} from '../utils/format';

const XAxis = RechartsXAxis as unknown as React.ComponentType<Record<string, unknown>>;
const YAxis = RechartsYAxis as unknown as React.ComponentType<Record<string, unknown>>;
const Tooltip = RechartsTooltip as unknown as React.ComponentType<Record<string, unknown>>;
const Bar = RechartsBar as unknown as React.ComponentType<Record<string, unknown>>;

export type ChartMetricMode = 'cost' | 'tokens';

/**
 * Single-hue blue ramp for the 4 token components:
 * - Input:        var(--blue-5)
 * - Output:       var(--blue-4)
 * - Thinking:     var(--blue-3)
 * - Cached input: var(--blue-2)
 */
export const TOKEN_SEGMENT_PALETTE = {
  uncachedInput: {
    label: 'Input',
    fullLabel: 'Input',
    stroke: 'var(--blue-5)',
    dotClass: 'bg-blue-5',
    barClass: 'bg-blue-5',
  },
  output: {
    label: 'Output',
    fullLabel: 'Output',
    stroke: 'var(--blue-4)',
    dotClass: 'bg-blue-4',
    barClass: 'bg-blue-4',
  },
  thinking: {
    label: 'Thinking',
    fullLabel: 'Thinking',
    stroke: 'var(--blue-3)',
    dotClass: 'bg-blue-3',
    barClass: 'bg-blue-3',
  },
  cachedInput: {
    label: 'Cached input',
    fullLabel: 'Cached input',
    stroke: 'var(--blue-2)',
    dotClass: 'bg-blue-2',
    barClass: 'bg-blue-2',
  },
} as const;

interface TooltipProps {
  active?: boolean;
  label?: string | number;
  payload?: Array<{ payload?: DailyUsagePoint }>;
  metricMode: ChartMetricMode;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
}

function UsageTooltip({
  active,
  payload,
  label,
  metricMode,
  displayCurrency,
  exchangeRateToUsd,
}: TooltipProps) {
  if (!active || !payload || payload.length === 0) return null;
  const pt = payload[0]?.payload;
  if (!pt) return null;

  const isLocal =
    displayCurrency !== undefined
      ? displayCurrency !== 'USD'
      : isLocalDisplayCurrencyActive();
  const fmtMoney = (usd: number, usdDecimals = 4) =>
    formatDisplayCurrency(usd, {
      decimals: isLocal ? undefined : usdDecimals,
      currency: displayCurrency,
      rate: exchangeRateToUsd,
    });

  const totalInput = pt.uncachedInputTokens + pt.cachedInputTokens;
  const cacheHitPct = totalInput > 0 ? (pt.cachedInputTokens / totalInput) * 100 : 0;

  return (
    <div className="min-w-[252px] rounded-xl border border-line bg-card p-3 text-small shadow-[var(--shadow-popover)]">
      <div className="flex items-center justify-between gap-4 border-b border-line pb-1.5">
        <span className="font-semibold text-ink">
          {formatShortDate(String(label ?? pt.date))}
        </span>
        <span className="font-mono-tabular text-caption text-muted">
          {pt.requestCount.toLocaleString('en-US')} {pt.requestCount === 1 ? 'request' : 'requests'}
        </span>
      </div>

      <div className="mt-2 space-y-1.5 font-mono-tabular text-caption">
        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2.5 shrink-0 rounded-[3px] bg-blue-5" />
            Input
          </span>
          <span className="text-ink">
            {metricMode === 'cost'
              ? `${fmtMoney(pt.inputCostUsd, 4)} (${formatTokens(pt.uncachedInputTokens)})`
              : `${formatTokens(pt.uncachedInputTokens)} (${fmtMoney(pt.inputCostUsd, 4)})`}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2.5 shrink-0 rounded-[3px] bg-blue-4" />
            Output
          </span>
          <span className="text-ink">
            {metricMode === 'cost'
              ? `${fmtMoney(pt.outputCostUsd, 4)} (${formatTokens(pt.outputTokens)})`
              : `${formatTokens(pt.outputTokens)} (${fmtMoney(pt.outputCostUsd, 4)})`}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2.5 shrink-0 rounded-[3px] bg-blue-3" />
            Thinking
          </span>
          <span className="text-ink">
            {metricMode === 'cost'
              ? `${fmtMoney(pt.thinkingCostUsd, 4)} (${formatTokens(pt.thinkingTokens)})`
              : `${formatTokens(pt.thinkingTokens)} (${fmtMoney(pt.thinkingCostUsd, 4)})`}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2.5 shrink-0 rounded-[3px] bg-blue-2" />
            Cached input
          </span>
          <span className="text-positive">
            {metricMode === 'cost'
              ? `${fmtMoney(pt.cachedInputCostUsd, 4)} (${formatTokens(pt.cachedInputTokens)})`
              : `${formatTokens(pt.cachedInputTokens)} (${fmtMoney(pt.cachedInputCostUsd, 4)})`}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-line pt-1.5 font-semibold text-ink">
          <span>Total</span>
          <span>
            {fmtMoney(pt.totalUsd, 4)} · {formatTokens(pt.totalTokens)} tokens
          </span>
        </div>

        {pt.cacheSavingsUsd > 0 || pt.downgradeSavingsUsd > 0 ? (
          <div className="space-y-0.5 border-t border-line pt-1 text-caption text-positive">
            {pt.cacheSavingsUsd > 0 ? (
              <div className="flex items-center justify-between gap-4">
                <span>Cache savings ({cacheHitPct.toFixed(0)}% hit)</span>
                <span>+{fmtMoney(pt.cacheSavingsUsd, 4)}</span>
              </div>
            ) : null}
            {pt.downgradeSavingsUsd > 0 ? (
              <div className="flex items-center justify-between gap-4">
                <span>Cheaper model savings</span>
                <span>+{fmtMoney(pt.downgradeSavingsUsd, 4)}</span>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

interface TokenBreakdownChartProps {
  data: DailyUsagePoint[];
  metricMode: ChartMetricMode;
  height?: number;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
}

export function TokenBreakdownChart({
  data,
  metricMode,
  height = 240,
  displayCurrency,
  exchangeRateToUsd,
}: TokenBreakdownChartProps) {
  const isLocal =
    displayCurrency !== undefined
      ? displayCurrency !== 'USD'
      : isLocalDisplayCurrencyActive();
  return (
    <div
      className="w-full"
      style={{ height }}
      data-testid="token-breakdown-chart"
    >
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--line)" strokeDasharray="3 3" />
          <XAxis
            dataKey="date"
            tickFormatter={formatShortDate}
            tick={{ fontSize: 12, fill: 'var(--muted)' }}
            axisLine={{ stroke: 'var(--line)' }}
            tickLine={false}
          />
          <YAxis
            tickFormatter={(v: number) =>
              metricMode === 'cost'
                ? formatDisplayCurrency(v, {
                    compact: true,
                    decimals: isLocal ? undefined : v >= 1 ? 0 : 2,
                    currency: displayCurrency,
                    rate: exchangeRateToUsd,
                  })
                : formatTokens(v)
            }
            tick={{ fontSize: 12, fill: 'var(--muted)' }}
            axisLine={false}
            tickLine={false}
            width={58}
          />
          <Tooltip
            content={
              <UsageTooltip
                metricMode={metricMode}
                displayCurrency={displayCurrency}
                exchangeRateToUsd={exchangeRateToUsd}
              />
            }
            cursor={{ fill: 'var(--well)', opacity: 0.55 }}
          />
          <Bar
            dataKey={metricMode === 'cost' ? 'inputCostUsd' : 'uncachedInputTokens'}
            stackId="usage"
            fill="var(--blue-5)"
            name="Input"
            isAnimationActive={false}
          />
          <Bar
            dataKey={metricMode === 'cost' ? 'outputCostUsd' : 'outputTokens'}
            stackId="usage"
            fill="var(--blue-4)"
            name="Output"
            isAnimationActive={false}
          />
          <Bar
            dataKey={metricMode === 'cost' ? 'thinkingCostUsd' : 'thinkingTokens'}
            stackId="usage"
            fill="var(--blue-3)"
            name="Thinking"
            isAnimationActive={false}
          />
          <Bar
            dataKey={metricMode === 'cost' ? 'cachedInputCostUsd' : 'cachedInputTokens'}
            stackId="usage"
            fill="var(--blue-2)"
            radius={[4, 4, 0, 0]}
            name="Cached input"
            isAnimationActive={false}
          />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export interface TokenMixSegmentBarProps {
  inputCostUsd: number;
  outputCostUsd: number;
  thinkingCostUsd: number;
  cachedInputCostUsd: number;
  totalUsd: number;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  className?: string;
}

/**
 * Compact 4-segment single-hue blue token mix bar + 2x2 legend.
 */
export function TokenMixSegmentBar({
  inputCostUsd,
  outputCostUsd,
  thinkingCostUsd,
  cachedInputCostUsd,
  totalUsd,
  displayCurrency,
  exchangeRateToUsd,
  className = '',
}: TokenMixSegmentBarProps) {
  const isLocal =
    displayCurrency !== undefined
      ? displayCurrency !== 'USD'
      : isLocalDisplayCurrencyActive();
  const fmtMoney = (usd: number, usdDecimals = 2) =>
    formatDisplayCurrency(usd, {
      decimals: isLocal ? undefined : usdDecimals,
      currency: displayCurrency,
      rate: exchangeRateToUsd,
    });
  const denom = Math.max(totalUsd, 0.000001);
  const segments = [
    {
      key: 'uncachedInput',
      label: TOKEN_SEGMENT_PALETTE.uncachedInput.label,
      usd: inputCostUsd,
      share: totalUsd > 0 ? (inputCostUsd / denom) * 100 : 0,
      barClass: TOKEN_SEGMENT_PALETTE.uncachedInput.barClass,
      dotClass: TOKEN_SEGMENT_PALETTE.uncachedInput.dotClass,
    },
    {
      key: 'output',
      label: TOKEN_SEGMENT_PALETTE.output.label,
      usd: outputCostUsd,
      share: totalUsd > 0 ? (outputCostUsd / denom) * 100 : 0,
      barClass: TOKEN_SEGMENT_PALETTE.output.barClass,
      dotClass: TOKEN_SEGMENT_PALETTE.output.dotClass,
    },
    {
      key: 'thinking',
      label: TOKEN_SEGMENT_PALETTE.thinking.label,
      usd: thinkingCostUsd,
      share: totalUsd > 0 ? (thinkingCostUsd / denom) * 100 : 0,
      barClass: TOKEN_SEGMENT_PALETTE.thinking.barClass,
      dotClass: TOKEN_SEGMENT_PALETTE.thinking.dotClass,
    },
    {
      key: 'cachedInput',
      label: TOKEN_SEGMENT_PALETTE.cachedInput.label,
      usd: cachedInputCostUsd,
      share: totalUsd > 0 ? (cachedInputCostUsd / denom) * 100 : 0,
      barClass: TOKEN_SEGMENT_PALETTE.cachedInput.barClass,
      dotClass: TOKEN_SEGMENT_PALETTE.cachedInput.dotClass,
    },
  ];

  const activeSegments = segments.filter((s) => s.share > 0);

  return (
    <div className={className} data-testid="token-mix-segment-bar">
      <div
        role="img"
        aria-label="Token cost breakdown by component"
        className="flex h-2.5 w-full items-center gap-1 overflow-hidden rounded-full bg-well"
      >
        {totalUsd > 0 && activeSegments.length > 0 ? (
          activeSegments.map((seg) => (
            <span
              key={seg.key}
              title={`${seg.label}: ${fmtMoney(seg.usd, 4)} (${seg.share.toFixed(1)}%)`}
              className={`h-full min-w-[6px] rounded-full transition-[flex-grow] duration-300 ${seg.barClass}`}
              style={{ flexGrow: Math.max(seg.share, 3) }}
            />
          ))
        ) : (
          <span className="h-full w-full rounded-full bg-well" />
        )}
      </div>

      <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-small">
        {segments.map((seg) => (
          <div key={seg.key} className="flex min-w-0 items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 text-mid">
              <span
                aria-hidden="true"
                className={`size-2 shrink-0 rounded-full ${seg.dotClass}`}
              />
              <span className="truncate" title={seg.label}>
                {seg.label}
              </span>
            </span>
            <span
              title={formatUsdSubtitle(seg.usd, 2) ?? undefined}
              className="shrink-0 font-mono-tabular text-caption font-medium text-ink"
            >
              {fmtMoney(seg.usd, 2)}
              <span className="ml-1 text-caption font-normal text-muted">
                {seg.share.toFixed(0)}%
              </span>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
