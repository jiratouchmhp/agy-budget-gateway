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
    <div className="min-w-[240px] rounded-lg border border-border bg-surface p-3 text-xs shadow-[var(--shadow-popover)]">
      <div className="flex items-center justify-between gap-4 border-b border-border pb-1.5">
        <span className="font-semibold text-ink-primary">
          {formatShortDate(String(label ?? pt.date))}
        </span>
        <span className="font-mono-tabular text-[11px] text-ink-muted">
          {pt.requestCount.toLocaleString('en-US')} req{pt.requestCount === 1 ? '' : 's'}
        </span>
      </div>

      <div className="mt-2 space-y-1.5 font-mono-tabular text-[11.5px]">
        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-ink-secondary">
            <span className="h-2 w-2 rounded-xs bg-[#0F766E]" />
            Uncached Input
          </span>
          <span className="text-ink-primary">
            {metricMode === 'cost'
              ? `${formatCurrency(pt.inputCostUsd, 4)} (${formatTokens(pt.uncachedInputTokens)})`
              : `${formatTokens(pt.uncachedInputTokens)} (${formatCurrency(pt.inputCostUsd, 4)})`}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-ink-secondary">
            <span className="h-2 w-2 rounded-xs bg-[#14B8A6]" />
            Cached Input
          </span>
          <span className="text-status-healthy">
            {metricMode === 'cost'
              ? `${formatCurrency(pt.cachedInputCostUsd, 4)} (${formatTokens(pt.cachedInputTokens)})`
              : `${formatTokens(pt.cachedInputTokens)} (${formatCurrency(pt.cachedInputCostUsd, 4)})`}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-ink-secondary">
            <span className="h-2 w-2 rounded-xs bg-[#2563EB]" />
            Output
          </span>
          <span className="text-ink-primary">
            {metricMode === 'cost'
              ? `${formatCurrency(pt.outputCostUsd, 4)} (${formatTokens(pt.outputTokens)})`
              : `${formatTokens(pt.outputTokens)} (${formatCurrency(pt.outputCostUsd, 4)})`}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-ink-secondary">
            <span className="h-2 w-2 rounded-xs bg-[#D97706]" />
            Thinking
          </span>
          <span className="text-ink-primary">
            {metricMode === 'cost'
              ? `${formatCurrency(pt.thinkingCostUsd, 4)} (${formatTokens(pt.thinkingTokens)})`
              : `${formatTokens(pt.thinkingTokens)} (${formatCurrency(pt.thinkingCostUsd, 4)})`}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-border pt-1.5 font-semibold text-ink-primary">
          <span>Total Settled</span>
          <span>
            {formatCurrency(pt.totalUsd, 4)} · {formatTokens(pt.totalTokens)} tok
          </span>
        </div>

        {pt.cacheSavingsUsd > 0 || pt.downgradeSavingsUsd > 0 ? (
          <div className="space-y-0.5 border-t border-border pt-1 text-[11px] text-status-healthy">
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
        <BarChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#ECEAE4" />
          <XAxis
            dataKey="date"
            tickFormatter={formatShortDate}
            tick={{ fontSize: 11, fill: '#71717A', fontFamily: 'JetBrains Mono' }}
            axisLine={{ stroke: '#E5E3DC' }}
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
            tick={{ fontSize: 11, fill: '#71717A', fontFamily: 'JetBrains Mono' }}
            axisLine={false}
            tickLine={false}
            width={62}
          />
          <Tooltip content={<UsageTooltip metricMode={metricMode} />} />
          <Bar
            dataKey={metricMode === 'cost' ? 'inputCostUsd' : 'uncachedInputTokens'}
            stackId="usage"
            fill="#0F766E"
            name="Uncached Input"
            isAnimationActive={false}
          />
          <Bar
            dataKey={metricMode === 'cost' ? 'cachedInputCostUsd' : 'cachedInputTokens'}
            stackId="usage"
            fill="#14B8A6"
            name="Cached Input"
            isAnimationActive={false}
          />
          <Bar
            dataKey={metricMode === 'cost' ? 'outputCostUsd' : 'outputTokens'}
            stackId="usage"
            fill="#2563EB"
            name="Output"
            isAnimationActive={false}
          />
          <Bar
            dataKey={metricMode === 'cost' ? 'thinkingCostUsd' : 'thinkingTokens'}
            stackId="usage"
            fill="#D97706"
            radius={[3, 3, 0, 0]}
            name="Thinking"
            isAnimationActive={false}
          />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
