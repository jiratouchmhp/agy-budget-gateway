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
    <div className="rounded-xl border border-line bg-card p-3 text-xs shadow-[var(--shadow-popover)]">
      <p className="font-semibold text-ink">{formatShortDate(String(label ?? point.date))}</p>
      <div className="mt-2 space-y-1 font-mono-tabular">
        <div className="flex items-center justify-between gap-5">
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2 rounded-full bg-blue-4" />
            1P Gemini
          </span>
          <span className="font-semibold text-blue-4">
            {formatCurrency(point.firstPartyUsd, 2)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-5">
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2 rounded-full bg-blue-5" />
            3P Claude/OpenAI
          </span>
          <span className="font-semibold text-blue-5">
            {formatCurrency(point.thirdPartyUsd, 2)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-5 border-t border-line pt-1">
          <span className="text-mid">Total Settled</span>
          <span className="font-semibold text-ink">
            {formatCurrency(point.totalUsd, 2)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-5 text-positive">
          <span>Cache Savings</span>
          <span>{formatCurrency(point.cacheSavingsUsd, 2)}</span>
        </div>
        <div className="flex items-center justify-between gap-5 text-muted">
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
        <AreaChart data={data} margin={{ top: 10, right: 12, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id="fillFirstParty" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--blue-4)" stopOpacity={0.2} />
              <stop offset="100%" stopColor="var(--blue-4)" stopOpacity={0} />
            </linearGradient>
            <linearGradient id="fillThirdParty" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--blue-5)" stopOpacity={0.18} />
              <stop offset="100%" stopColor="var(--blue-5)" stopOpacity={0.01} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} stroke="var(--line)" />
          <XAxis
            dataKey="date"
            tickFormatter={formatShortDate}
            tick={{ fontSize: 11.5, fill: 'var(--mid)', fontFamily: 'JetBrains Mono' }}
            axisLine={{ stroke: 'var(--line)' }}
            tickLine={false}
          />
          <YAxis
            tickFormatter={(v: number) => `$${v}`}
            tick={{ fontSize: 11.5, fill: 'var(--mid)', fontFamily: 'JetBrains Mono' }}
            axisLine={false}
            tickLine={false}
            width={56}
          />
          <Tooltip content={<SpendChartTooltip />} />
          <Area
            type="monotone"
            dataKey="firstPartyUsd"
            stackId="spend"
            stroke="var(--blue-4)"
            strokeWidth={2}
            fill="url(#fillFirstParty)"
            activeDot={{ r: 4, fill: 'var(--blue-4)', stroke: 'var(--card)', strokeWidth: 2 }}
            name="1P Gemini"
            isAnimationActive={false}
          />
          <Area
            type="monotone"
            dataKey="thirdPartyUsd"
            stackId="spend"
            stroke="var(--blue-5)"
            strokeWidth={2}
            fill="url(#fillThirdParty)"
            activeDot={{ r: 4, fill: 'var(--blue-5)', stroke: 'var(--card)', strokeWidth: 2 }}
            name="3P Claude/OpenAI"
            isAnimationActive={false}
          />
          {showCacheOverlay ? (
            <Area
              type="monotone"
              dataKey="cacheSavingsUsd"
              stroke="var(--previous)"
              strokeWidth={1.5}
              strokeDasharray="4 4"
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
