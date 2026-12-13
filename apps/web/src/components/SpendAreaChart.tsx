import type React from 'react';
import type { DailySpendPoint } from '@agy/shared';
import {
  Area as RechartsArea,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis as RechartsXAxis,
  YAxis as RechartsYAxis,
} from 'recharts';
import { formatCurrency, formatShortDate } from '../utils/format';

// Recharts v2 class component definitions extend an older @types/react PureComponent signature;
// casting to React.ComponentType bridges React 19 JSX typing cleanly without runtime overhead.
const XAxis = RechartsXAxis as unknown as React.ComponentType<Record<string, unknown>>;
const YAxis = RechartsYAxis as unknown as React.ComponentType<Record<string, unknown>>;
const Tooltip = RechartsTooltip as unknown as React.ComponentType<Record<string, unknown>>;
const Area = RechartsArea as unknown as React.ComponentType<Record<string, unknown>>;

interface CustomTooltipProps {
  active?: boolean;
  label?: string | number;
  payload?: Array<{ payload?: DailySpendPoint }>;
}

function SpendChartTooltip({ active, payload, label }: CustomTooltipProps) {
  if (!active || !payload || payload.length === 0) return null;
  const point = payload[0]?.payload;
  if (!point) return null;

  return (
    <div className="rounded-lg border border-border bg-surface p-3 text-xs shadow-[var(--shadow-popover)]">
      <p className="font-semibold text-ink-primary">{formatShortDate(String(label ?? point.date))}</p>
      <div className="mt-2 space-y-1 font-mono-tabular">
        <div className="flex items-center justify-between gap-5">
          <span className="text-ink-secondary">1P Gemini</span>
          <span className="font-semibold text-[#0F766E]">
            {formatCurrency(point.firstPartyUsd, 2)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-5">
          <span className="text-ink-secondary">3P Claude/OpenAI</span>
          <span className="font-semibold text-[#2563EB]">
            {formatCurrency(point.thirdPartyUsd, 2)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-5 border-t border-border pt-1">
          <span className="text-ink-secondary">Total Settled</span>
          <span className="font-semibold text-ink-primary">
            {formatCurrency(point.totalUsd, 2)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-5 text-[#78716C]">
          <span>Cache Savings</span>
          <span>{formatCurrency(point.cacheSavingsUsd, 2)}</span>
        </div>
        <div className="flex items-center justify-between gap-5 text-ink-muted">
          <span>Requests</span>
          <span>{point.requestCount.toLocaleString('en-US')}</span>
        </div>
      </div>
    </div>
  );
}

interface SpendAreaChartProps {
  data: DailySpendPoint[];
  showCacheOverlay: boolean;
}

export function SpendAreaChart({ data, showCacheOverlay }: SpendAreaChartProps) {
  return (
    <div className="h-[264px] w-full" data-testid="spend-area-chart">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id="fillFirstParty" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor="#0F766E" stopOpacity={0.22} />
              <stop offset="95%" stopColor="#0F766E" stopOpacity={0.02} />
            </linearGradient>
            <linearGradient id="fillThirdParty" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor="#2563EB" stopOpacity={0.2} />
              <stop offset="95%" stopColor="#2563EB" stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#ECEAE4" />
          <XAxis
            dataKey="date"
            tickFormatter={formatShortDate}
            tick={{ fontSize: 11, fill: '#71717A', fontFamily: 'JetBrains Mono' }}
            axisLine={{ stroke: '#E5E3DC' }}
            tickLine={false}
          />
          <YAxis
            tickFormatter={(v: number) => `$${v}`}
            tick={{ fontSize: 11, fill: '#71717A', fontFamily: 'JetBrains Mono' }}
            axisLine={false}
            tickLine={false}
            width={56}
          />
          <Tooltip content={<SpendChartTooltip />} />
          <Area
            type="monotone"
            dataKey="firstPartyUsd"
            stackId="spend"
            stroke="#0F766E"
            strokeWidth={2}
            fill="url(#fillFirstParty)"
            name="1P Gemini"
            isAnimationActive={false}
          />
          <Area
            type="monotone"
            dataKey="thirdPartyUsd"
            stackId="spend"
            stroke="#2563EB"
            strokeWidth={2}
            fill="url(#fillThirdParty)"
            name="3P Claude/OpenAI"
            isAnimationActive={false}
          />
          {showCacheOverlay ? (
            <Area
              type="monotone"
              dataKey="cacheSavingsUsd"
              stroke="#A8A29E"
              strokeWidth={1.75}
              strokeDasharray="4 3"
              fill="none"
              name="Cache Savings"
              isAnimationActive={false}
            />
          ) : null}
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
