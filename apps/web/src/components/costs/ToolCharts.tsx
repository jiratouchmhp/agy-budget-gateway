import { useEffect, useMemo, useState } from 'react';
import { Bot, FileText, Globe, Hourglass, ListTodo, Plug, SearchCode, SquareTerminal, TriangleAlert, Webhook, Wrench, type LucideIcon } from 'lucide-react';
import { describeSlowTools, describeToolFailureCount, describeToolMix, type ToolCategory } from '@agy/shared';
import { getToolUsageAnalytics, type ExtendedToolUsageAnalyticsResponse } from '../../api/client';
import { formatLatency } from '../../utils/format';
import { toolColor } from '../adoption/toolKinds';
import { BarList, SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { IconTile } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import { TrendChart, ColumnChart, formatCount, formatPercentWhole } from '../viz';
import { formatShare } from './costsUtils';
import { ShareList } from './parts';
import { endsToday, groupDays } from './periods';

const ICONS: Partial<Record<ToolCategory, LucideIcon>> = {
  filesystem: FileText,
  terminal: SquareTerminal,
  code_search: SearchCode,
  mcp: Plug,
  web_browser: Globe,
  subagent: Bot,
  planning: ListTodo,
  hook: Webhook,
};
export const toolIcon = (category: ToolCategory): LucideIcon => ICONS[category] ?? Wrench;

const SLOWEST = 5;

/** Which tools agents use, how often they fail and which are slow. */
export function ToolCharts({
  scope,
  period,
  wait,
  category,
  onCategory,
}: {
  scope: SelectedScope;
  period: SelectedPeriod;
  wait: boolean;
  category: string;
  onCategory: (category: string) => void;
}) {
  const [data, setData] = useState<ExtendedToolUsageAnalyticsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { scopeType, scopeId } = scope;
  const { range, month } = period;

  useEffect(() => {
    if (wait) return;
    const controller = new AbortController();
    setError(null);
    setData(null);
    getToolUsageAnalytics(
      { scopeType, scopeId, range: month ? undefined : range, month: month ?? undefined, sortBy: 'latency_desc', pageSize: SLOWEST },
      { signal: controller.signal },
    )
      .then((res) => !controller.signal.aborted && setData(res))
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Please try again.');
      });
    return () => controller.abort();
  }, [wait, scopeType, scopeId, range, month, attempt]);

  const mix = (data?.categoryMix ?? [])
    .filter((c) => c.invocations > 0)
    .sort((a, b) => b.invocations - a.invocations)
    .map((c) => ({
      id: c.category,
      label: c.label,
      value: c.invocations,
      color: toolColor(c.category),
      display: formatCount(c.invocations),
      right: formatShare(c.sharePct),
      mark: <IconTile icon={toolIcon(c.category)} size="sm" />,
    }));
  const trend = data?.dailyTrend ?? [];
  const groups = useMemo(() => groupDays(trend.map((d) => d.date)), [trend]);
  const calls = groups.add(trend.map((d) => d.totalInvocations));
  const failures = groups.add(trend.map((d) => d.errorCount));
  const rates = calls.map((n, i) => (n > 0 ? (100 * failures[i]) / n : null));
  const all = data?.summary.totalInvocations ?? 0;
  const failed = data?.summary.errorCount ?? 0;
  const slow = (data?.topTools ?? []).filter((t) => (t.p95DurationMs ?? 0) > 0).map((t) => ({ name: t.toolName, server: t.mcpServer, ms: t.p95DurationMs!, typical: t.p50DurationMs, category: t.category }));
  slow.sort((a, b) => b.ms - a.ms);

  const placeholder = (title: string) =>
    error ? (
      <LoadError what={title} detail={error} onRetry={() => setAttempt((n) => n + 1)} />
    ) : !data ? (
      <Skeleton className="h-[230px] w-full" />
    ) : all === 0 ? (
      <EmptyArt size="sm" title="No tool calls in this period" />
    ) : null;

  const numbers = {
    columns: [groups.weekly ? 'Week' : 'Day', 'Tool calls', 'Failed', 'Share'],
    rows: groups.titles.map((t, i) => [t, formatCount(calls[i]), formatCount(failures[i]), rates[i] === null ? 'None' : formatShare(rates[i]!)]),
  };

  return (
    <>
      <Card span={4} icon={Wrench} title="Tool mix" finding={describeToolMix(mix)} testId="costs-tools-mix">
        {placeholder('Tool mix') ?? (
          <>
            <SplitBar label="Tool calls by kind" parts={mix} />
            <ShareList rows={mix} picked={category} onPick={onCategory} className="mt-2 grid flex-1 auto-rows-fr" />
          </>
        )}
      </Card>
      <Card span={4} icon={TriangleAlert} tone={all > 0 && failed / all >= 0.1 ? 'warn' : 'blue'} title="Failed tool calls" finding={data ? describeToolFailureCount(failed, all) : null} testId="costs-tools-failures">
        {placeholder('Failed tool calls') ??
          (rates.filter((r) => r !== null).length < 5 ? (
            <ColumnChart
              label="Share of tool calls that failed, by day"
              height={186}
              format={formatPercentWhole}
              track={rates.length > 7}
              x={groups.labels}
              titles={groups.titles}
              series={[{ id: 'failed', label: 'Failed', color: 'var(--bad-fill)', values: rates.map((r) => r ?? 0) }]}
              table={numbers}
            />
          ) : (
            <TrendChart
              label="Share of tool calls that failed, by day"
              height={186}
              format={formatPercentWhole}
              x={groups.labels}
              series={[{ id: 'failed', label: 'Failed', color: 'var(--bad-fill)', values: rates }]}
              todayIsPartial={endsToday(period) && !groups.weekly}
              table={numbers}
            />
          ))}
      </Card>
      <Card
        span={4}
        wide
        icon={Hourglass}
        title="Slowest tools"
        finding={describeSlowTools(slow.map((t) => ({ label: t.name, ms: t.ms })))}
        info="The time that 95 of 100 calls stay under. The smaller figure is what half of the calls stay under."
        testId="costs-tools-slowest"
      >
        {placeholder('Slowest tools') ??
          (slow.length === 0 ? (
            <EmptyArt size="sm" title="Durations are not measured yet" />
          ) : (
            <>
              <p className="mb-1 flex justify-end gap-2 text-caption text-muted">
                <span>Slowest 5%</span>
                {slow.some((t) => t.typical !== null) ? <span className="min-w-9 text-right">Typical</span> : null}
              </p>
              <BarList
                label="Slowest tools"
                items={slow.map((t) => ({
                  id: `${t.server ?? ''}/${t.name}`,
                  label: t.server ? `${t.name} (${t.server})` : t.name,
                  value: t.ms,
                  display: formatLatency(t.ms),
                  right: t.typical === null ? undefined : formatLatency(t.typical),
                  icon: toolIcon(t.category),
                }))}
              />
            </>
          ))}
      </Card>
    </>
  );
}
