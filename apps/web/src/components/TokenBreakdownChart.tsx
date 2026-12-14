import type React from 'react';
import type { DailyUsagePoint } from '@agy/shared';
import {
  Bar as RechartsBar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis as RechartsXAxis,
  YAxis as RechartsYAxis,
} from 'recharts';
import { formatCurrency, formatShortDate, formatTokens } from '../utils/format';

// Recharts v2 class components extend an older @types/react PureComponent signature;
// casting bridges React 19 JSX typing cleanly with zero runtime overhead.
const XAxis = RechartsXAxis as unknown as React.ComponentType<Record<string, unknown>>;
const YAxis = RechartsYAxis as unknown as React.ComponentType<Record<string, unknown>>;
const Tooltip = RechartsTooltip as unknown as React.ComponentType<Record<string, unknown>>;
const Bar = RechartsBar as unknown as React.ComponentType<Record<string, unknown>>;

export type ChartMetricMode = 'cost' | 'tokens';

interface TooltipProps {
  active?: boolean;
  label?: string | number;
  payload?: Array<{ payload?: DailyUsagePoint }>;
  metricMode: ChartMetricMode;
}

function UsageTooltip({ active, payload, label, metricMode }: TooltipProps) {
  if (!active || !payload || payload.length === 0) return null;
  const pt = payload[0]?.payload;
  if (!pt) return null;

  const totalInput = pt.uncachedInputTokens + pt.cachedInputTokens;
  const cacheHitPct = totalInput > 0 ? (pt.cachedInputTokens / totalInput) * 100 : 0;

  return (
    <div className="min-w-[248px] rounded-xl border border-line bg-card p-3 text-xs shadow-[var(--shadow-popover)]">
      <div className="flex items-center justify-between gap-4 border-b border-line pb-1.5">
        <span className="font-semibold text-ink">
          {formatShortDate(String(label ?? pt.date))}
        </span>
        <span className="font-mono-tabular text-[11px] text-muted">
          {pt.requestCount.toLocaleString('en-US')} req{pt.requestCount === 1 ? '' : 's'}
        </span>
      </div>

      <div className="mt-2 space-y-1.5 font-mono-tabular text-[11.5px]">
        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2.5 rounded-[3px] bg-blue-5" />
            Uncached Input
          </span>
          <span className="text-ink">
            {metricMode === 'cost'
              ? `${formatCurrency(pt.inputCostUsd, 4)} (${formatTokens(pt.uncachedInputTokens)})`
              : `${formatTokens(pt.uncachedInputTokens)} (${formatCurrency(pt.inputCostUsd, 4)})`}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2.5 rounded-[3px] bg-blue-4" />
            Output
          </span>
          <span className="text-ink">
            {metricMode === 'cost'
              ? `${formatCurrency(pt.outputCostUsd, 4)} (${formatTokens(pt.outputTokens)})`
              : `${formatTokens(pt.outputTokens)} (${formatCurrency(pt.outputCostUsd, 4)})`}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2.5 rounded-[3px] bg-blue-3" />
            Thinking
          </span>
          <span className="text-ink">
            {metricMode === 'cost'
              ? `${formatCurrency(pt.thinkingCostUsd, 4)} (${formatTokens(pt.thinkingTokens)})`
              : `${formatTokens(pt.thinkingTokens)} (${formatCurrency(pt.thinkingCostUsd, 4)})`}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2.5 rounded-[3px] bg-blue-2" />
            Cached Input
          </span>
          <span className="text-positive">
            {metricMode === 'cost'
              ? `${formatCurrency(pt.cachedInputCostUsd, 4)} (${formatTokens(pt.cachedInputTokens)})`
              : `${formatTokens(pt.cachedInputTokens)} (${formatCurrency(pt.cachedInputCostUsd, 4)})`}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-line pt-1.5 font-semibold text-ink">
          <span>Total Settled</span>
          <span>
            {formatCurrency(pt.totalUsd, 4)} · {formatTokens(pt.totalTokens)} tok
          </span>
        </div>

        {pt.cacheSavingsUsd > 0 || pt.downgradeSavingsUsd > 0 ? (
          <div className="space-y-0.5 border-t border-line pt-1 text-[11px] text-positive">
            {pt.cacheSavingsUsd > 0 ? (
              <div className="flex items-center justify-between gap-4">
                <span>Cache Savings ({cacheHitPct.toFixed(0)}% hit)</span>
                <span>+{formatCurrency(pt.cacheSavingsUsd, 4)}</span>
              </div>
            ) : null}
            {pt.downgradeSavingsUsd > 0 ? (
              <div className="flex items-center justify-between gap-4">
                <span>90% Downgrade Saved</span>
                <span>+{formatCurrency(pt.downgradeSavingsUsd, 4)}</span>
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
}

export function TokenBreakdownChart({ data, metricMode }: TokenBreakdownChartProps) {
  return (
    <div className="h-[280px] w-full" data-testid="token-breakdown-chart">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 10, right: 12, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--line)" />
          <XAxis
            dataKey="date"
            tickFormatter={formatShortDate}
            tick={{ fontSize: 11.5, fill: 'var(--mid)', fontFamily: 'JetBrains Mono' }}
            axisLine={{ stroke: 'var(--line)' }}
            tickLine={false}
          />
          <YAxis
            tickFormatter={(v: number) =>
              metricMode === 'cost'
                ? v >= 1
                  ? `$${v.toFixed(0)}`
                  : `$${v.toFixed(2)}`
                : formatTokens(v)
            }
            tick={{ fontSize: 11.5, fill: 'var(--mid)', fontFamily: 'JetBrains Mono' }}
            axisLine={false}
            tickLine={false}
            width={62}
          />
          <Tooltip content={<UsageTooltip metricMode={metricMode} />} cursor={{ fill: 'var(--well)', opacity: 0.6 }} />
          <Bar
            dataKey={metricMode === 'cost' ? 'inputCostUsd' : 'uncachedInputTokens'}
            stackId="usage"
            fill="var(--blue-5)"
            name="Uncached Input"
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
            name="Cached Input"
            isAnimationActive={false}
          />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
