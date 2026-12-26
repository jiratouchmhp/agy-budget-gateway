import { useCallback, useState, type ReactNode } from 'react';
import {
  describeClients,
  describeMcpServers,
  describeToolCalls,
  describeMostFailingTool,
  formatClientSurfaceLabel,
  formatToolCategoryLabel,
  type ToolCategory,
  type ToolDeepDiveDiagnosticsResponse,
  type ToolLeaderboardRow,
  type ToolRetryLoopRow,
  type ToolTelemetrySource,
} from '@agy/shared';
import { MonitorSmartphone, Plug, SquareTerminal, TriangleAlert, Wrench, Zap } from 'lucide-react';
import { getToolLogsPage, type ExtendedToolUsageAnalyticsResponse } from '../../api/client';
import { getDeepDiveSessions } from '../../api/deepDive';
import { Link } from '../../router';
import { canOpenPage, type RouteParams } from '../../routes';
import { useSession } from '../../session';
import { formatLatency, formatShortDate, formatTokens, pluralize } from '../../utils/format';
import { getTodayDateKeyInTz } from '../finops/finopsFormat';
import { Figure, KeyList } from '../finops/parts';
import type { Request } from '../finops/useRequest';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { BarList, Legend, SplitBar } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { KpiTabs, Segmented, type KpiItem } from '../ui/KpiTabs';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { ColumnChart, DonutChart, TrendChart, formatCount, formatMoney, formatPercentWhole } from '../viz';
import { TelemetryCoverageCard } from './TelemetryCoverageCard';
import {
  McpReliabilityQuadrantCard,
  ModelToolMatrixCard,
  ProgrammingLanguageCard,
  SchemaBloatCard,
  ToolErrorParetoCard,
  ToolRetryLoopsCard,
  TurnTerminationCard,
} from './ToolDiagnosticsCards';
import { ToolTableCard } from './ToolTableCard';
import { TOOL_KINDS, toolColor } from './toolKinds';

export type ToolSort = 'invocations_desc' | 'spend_desc' | 'error_rate_desc' | 'latency_desc' | 'name_asc';
type Data = ExtendedToolUsageAnalyticsResponse;

const num = (n: number) => n.toLocaleString('en-US');
const rate = (pct: number) => (pct > 0 && pct < 10 ? `${pct.toFixed(1)}%` : formatPercentWhole(pct));
const shortConversation = (id: string) => (id.length <= 16 ? id : `${id.slice(0, 8)}…${id.slice(-6)}`);

/** Calls by kind, failures or MCP calls, by day. The figures on top choose which. */
function DailyCard({ data }: { data: Data }) {
  const [view, setView] = useState('calls');
  const { summary: s, dailyTrend: days, timezone } = data;
  const failPct = Math.max(0, 100 - s.successRatePct);
  const x = days.map((d) => formatShortDate(d.date));
  const kinds = TOOL_KINDS.filter((k) => days.some((d) => k.daily(d) > 0));
  const partial = days[days.length - 1]?.date === getTodayDateKeyInTz(timezone);
  const items: KpiItem[] = [
    {
      id: 'calls',
      icon: Wrench,
      label: 'Tool calls',
      value: s.totalInvocations,
      format: formatCount,
      chip: { text: `${num(s.distinctToolsUsed)} ${s.distinctToolsUsed === 1 ? 'tool' : 'tools'}` },
      spark: days.map((d) => d.totalInvocations),
    },
    {
      id: 'failures',
      icon: TriangleAlert,
      label: 'Failure rate',
      value: failPct,
      format: rate,
      chip: {
        text: `${num(s.errorCount + s.deniedCount + s.canceledCount)} failed`,
        tone: failPct >= 15 ? 'bad' : failPct >= 5 ? 'warn' : 'plain',
      },
      spark: failPct > 0 ? days.map((d) => d.errorRatePct) : undefined,
      sparkColor: 'var(--hot-fill)',
    },
    {
      id: 'mcp',
      icon: Plug,
      label: 'MCP calls',
      value: s.mcpInvocations,
      format: formatCount,
      chip: { text: `${num(s.activeMcpServers)} ${s.activeMcpServers === 1 ? 'server' : 'servers'}` },
      spark: s.mcpInvocations > 0 ? days.map((d) => d.mcp) : undefined,
      sparkColor: 'var(--viz-2)',
    },
  ];
  const height = 236;
  return (
    <Card flush label="Tool calls by day" testId="tools-daily-trend-panel">
      <KpiTabs label="Tool figures" items={items} active={view} onChange={setView} />
      <div className="px-[18px] pt-3.5 pb-[18px]">
        {view === 'failures' ? (
          <TrendChart
            key="failures"
            label="Share of tool calls that failed, by day"
            height={height}
            x={x}
            series={[{ id: 'failed', label: 'Failed', values: days.map((d) => (d.totalInvocations > 0 ? d.errorRatePct : null)), color: 'var(--hot-fill)' }]}
            format={rate}
            tickFormat={formatPercentWhole}
            todayIsPartial={partial}
            header={
              <p className="text-small text-mid">
                {pluralize(s.errorCount, 'error')}, {num(s.deniedCount)} denied, {num(s.canceledCount)} canceled
              </p>
            }
            table={{ columns: ['Day', 'Calls', 'Failed', 'Failure rate'], rows: days.map((d, i) => [x[i], d.totalInvocations, d.errorCount, rate(d.errorRatePct)]) }}
          />
        ) : view === 'mcp' ? (
          <ColumnChart
            key="mcp"
            label="Calls to MCP servers by day"
            height={height}
            x={x}
            series={[{ id: 'mcp', label: 'MCP servers', values: days.map((d) => d.mcp), color: 'var(--viz-2)' }]}
            format={formatCount}
            header={<p className="text-small text-mid">{formatPercentWhole(s.mcpSharePct)} of all tool calls</p>}
            table={{ columns: ['Day', 'MCP calls', 'All calls'], rows: days.map((d, i) => [x[i], d.mcp, d.totalInvocations]) }}
          />
        ) : (
          <ColumnChart
            key="calls"
            label="Tool calls by day and kind"
            height={height}
            stacked
            x={x}
            series={kinds.map((k) => ({ id: k.id, label: k.label, values: days.map(k.daily), color: k.color }))}
            format={formatCount}
            header={<Legend items={kinds.map((k) => ({ label: k.label, color: k.color }))} />}
            table={{ columns: ['Day', ...kinds.map((k) => k.label), 'All'], rows: days.map((d, i) => [x[i], ...kinds.map((k) => k.daily(d)), d.totalInvocations]) }}
          />
        )}
      </div>
    </Card>
  );
}

function MixCard({ data, category, onFilter }: { data: Data; category: 'all' | ToolCategory; onFilter: (next: RouteParams) => void }) {
  const total = data.summary.totalInvocations;
  return (
    <Card
      span={5}
      icon={SquareTerminal}
      title="Tool mix"
      finding={describeToolCalls(total, data.summary.successRatePct)}
      info="Select a category to filter tools on this page."
      action={
        category === 'all' ? undefined : (
          <button type="button" onClick={() => onFilter({ kind: undefined })} className={linkClass}>
            Clear filter
          </button>
        )
      }
      testId="tools-category-mix-card"
    >
      <div className="flex flex-1 flex-wrap items-center gap-x-5 gap-y-3">
        <div className="w-[156px] shrink-0 max-sm:mx-auto">
          <DonutChart
            label="Tool calls by category"
            height={156}
            format={formatCount}
            parts={data.categoryMix.map((c) => ({ id: c.category, label: formatToolCategoryLabel(c.category), value: c.invocations, color: toolColor(c.category) }))}
            centre={
              <>
                <span className="text-title font-semibold">{num(total)}</span>
                <span className="text-caption text-muted">tool calls</span>
              </>
            }
          />
        </div>
        <KeyList
          className="min-w-[200px] flex-1"
          rows={data.categoryMix.map((c) => ({
            id: c.category,
            color: toolColor(c.category),
            label: formatToolCategoryLabel(c.category),
            note: c.errorCount > 0 ? `${rate(c.errorRatePct)} failed` : undefined,
            value: num(c.invocations),
            selected: category === c.category,
            onSelect: () => onFilter({ kind: category === c.category ? undefined : c.category }),
          }))}
        />
      </div>
    </Card>
  );
}

type Rank = 'invocations' | 'spend' | 'error_rate' | 'latency';
const RANKS: ReadonlyArray<{ id: Rank; label: string }> = [
  { id: 'invocations', label: 'Calls' },
  { id: 'error_rate', label: 'Failures' },
  { id: 'latency', label: 'Latency' },
  { id: 'spend', label: 'Spend' },
];

function RankCard({ data }: { data: Data }) {
  const [by, setBy] = useState<Rank>('invocations');
  const value = (t: ToolLeaderboardRow) =>
    by === 'spend' ? t.attributedUsd : by === 'error_rate' ? t.errorRatePct : by === 'latency' ? (t.p95DurationMs ?? 0) : t.invocations;
  const write = (t: ToolLeaderboardRow) =>
    by === 'spend'
      ? formatMoney(t.attributedUsd)
      : by === 'latency'
        ? t.p95DurationMs
          ? formatLatency(t.p95DurationMs)
          : 'Not reported'
        : num(t.invocations);
  const top = [...data.topTools].sort((a, b) => value(b) - value(a) || b.invocations - a.invocations).slice(0, 7);
  const most = Math.max(...top.map(value), 0) || 1;
  const { summary: s } = data;
  const timed = s.p50DurationMs !== null && s.p50DurationMs > 0;
  return (
    <Card
      span={7}
      icon={Zap}
      title="Top tools"
      finding={describeMostFailingTool(data.topTools)}
      info={
        timed
          ? `Half of all calls complete in under ${formatLatency(s.p50DurationMs)}, and 5% exceed ${formatLatency(s.p95DurationMs ?? s.p50DurationMs)}. "Latency" ranks each tool by that slowest 5% threshold.`
          : 'Latencies appear once editor telemetry is enabled.'
      }
      action={<Segmented label="Rank tools by" value={by} onChange={setBy} options={RANKS} />}
      testId="tools-leaderboard-card"
    >
      <ul className="grid gap-3">
        {top.map((t) => {
          const v = value(t);
          const bad = t.errorRatePct >= 7.5;
          const width = `${v > 0 ? Math.max(3, (100 * v) / most) : 0}%`;
          const parts =
            by === 'invocations'
              ? [
                  { id: 'ok', label: 'Succeeded', value: t.successCount, color: 'var(--viz-1)', display: num(t.successCount) },
                  { id: 'failed', label: 'Failed', value: t.invocations - t.successCount, color: 'var(--hot-fill)', display: num(t.invocations - t.successCount) },
                ]
              : [{ id: 'value', label: t.toolName, value: v, color: by === 'error_rate' ? 'var(--hot-fill)' : 'var(--viz-1)', display: by === 'error_rate' ? rate(v) : write(t) }];
          return (
            <li key={t.toolName}>
              <p className="flex flex-wrap items-baseline gap-x-3 text-small">
                <span className="min-w-0 font-code font-medium break-all text-ink">{t.toolName}</span>
                {t.mcpServer ? <span className="text-caption text-muted">{t.mcpServer}</span> : null}
                <span className="ml-auto font-mono-tabular font-semibold text-ink">{by === 'error_rate' ? pluralize(t.invocations, 'call') : write(t)}</span>
                <span className={`w-[70px] text-right font-mono-tabular text-caption ${bad ? 'font-semibold text-hot' : 'text-muted'}`}>{rate(t.errorRatePct)} failed</span>
              </p>
              <div className="mt-1.5 h-2 rounded-full bg-well">
                <div style={{ width }} className="transition-[width] duration-300">
                  {v > 0 ? <SplitBar height={8} label={t.toolName} parts={parts} /> : null}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      {by === 'invocations' ? (
        <Legend
          className="mt-auto pt-4"
          items={[
            { label: 'Succeeded', color: 'var(--viz-1)' },
            { label: 'Failed', color: 'var(--hot-fill)' },
          ]}
        />
      ) : null}
    </Card>
  );
}

function McpCard({ data }: { data: Data }) {
  const servers = data.mcpServers;
  const most = Math.max(...servers.map((m) => m.invocations), 0) || 1;
  const slowest = Math.max(...servers.map((m) => m.p95DurationMs ?? 0), 0);
  return (
    <Card
      span={7}
      wide
      icon={Plug}
      title="MCP servers"
      finding={describeMcpServers(servers)}
      info="Call volume, slowest 5% latency, and failure rate for each connected MCP server."
      testId="tools-workflow-health-card"
    >
      {servers.length === 0 ? (
        <EmptyArt size="sm" scene="list" title="No MCP server activity" detail="Connected servers appear with their first call." />
      ) : (
        <ul className="grid gap-4">
          {servers.slice(0, 6).map((m) => {
            const failed = Math.round((m.invocations * m.errorRatePct) / 100);
            return (
              <li key={m.mcpServer} className="rounded-xl border border-line px-3.5 py-3">
                <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-small">
                  <span className="font-code font-semibold text-ink">{m.mcpServer}</span>
                  <span className="text-muted">
                    {pluralize(m.toolCount, 'tool')}, {pluralize(m.uniqueUsers, 'user')}
                  </span>
                  <span className="ml-auto font-mono-tabular text-body font-semibold text-secondary-ink">{pluralize(m.invocations, 'call')}</span>
                </p>
                <div className="mt-2" style={{ width: `${Math.max(4, (100 * m.invocations) / most)}%` }}>
                  <SplitBar
                    height={10}
                    label={m.mcpServer}
                    parts={[
                      { id: 'ok', label: 'Succeeded', value: m.invocations - failed, color: 'var(--viz-2)', display: num(m.invocations - failed) },
                      { id: 'failed', label: 'Failed', value: failed, color: 'var(--hot-fill)', display: num(failed) },
                    ]}
                  />
                </div>
                <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted">
                  <span className={`font-mono-tabular font-semibold ${m.errorRatePct >= 7.5 ? 'text-hot' : 'text-ink'}`}>{rate(m.errorRatePct)} failed</span>
                  {m.p95DurationMs ? (
                    <span className="inline-flex items-center gap-1.5 font-mono-tabular">
                      <span>Slowest 5%:</span>
                      <span className="font-semibold text-ink">{formatLatency(m.p95DurationMs)}</span>
                      <span aria-hidden="true" className="h-1.5 w-12 overflow-hidden rounded-full bg-well">
                        <span style={{ width: `${(100 * m.p95DurationMs) / slowest}%` }} className="block h-full rounded-full bg-viz-3" />
                      </span>
                    </span>
                  ) : null}
                  <span className="font-mono-tabular">{formatTokens(m.resultEstTokens)} tokens</span>
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function ClientsCard({ data, settingsLink }: { data: Data; settingsLink?: ReactNode }) {
  const { clientFleet, hookOutcomes, summary: s } = data;
  const version = (v: string) => (v && v !== 'gateway-wire-only' && v !== 'unknown' ? ` ${v}` : '');
  const named = clientFleet.map((c) => ({ ...c, label: `${formatClientSurfaceLabel(c.clientSurface)}${version(c.clientVersion)}` }));
  const reporting = clientFleet.some((c) => c.otlpEnabled);
  return (
    <Card
      span={5}
      wide
      icon={MonitorSmartphone}
      title="Clients"
      finding={describeClients(named.map((c) => ({ label: c.label, people: c.uniqueUsers })))}
      info={
        reporting
          ? 'Client versions and latencies are reported by connected editors.'
          : 'Editor telemetry is not enabled yet. Configure it in Usage data settings for versions and latency.'
      }
      action={!reporting && settingsLink ? settingsLink : undefined}
    >
      {named.length === 0 ? (
        <EmptyArt size="sm" scene="list" title="No clients yet" detail="Clients appear with their first tool call." />
      ) : (
        <BarList
          label="Users by client and version"
          items={[...named].sort((a, b) => b.uniqueUsers - a.uniqueUsers).slice(0, 7).map((c) => ({
            id: `${c.clientSurface}-${c.clientVersion}`,
            label: c.label,
            value: c.uniqueUsers,
            display: pluralize(c.uniqueUsers, 'user'),
            right: c.otlpEnabled ? 'Telemetry on' : undefined,
          }))}
        />
      )}
      <div className="mt-auto grid grid-cols-2 gap-2.5 pt-4">
        <Figure
          label="Calls per turn"
          value={s.avgLlmCallsPerAgentTurn !== null ? `${s.avgLlmCallsPerAgentTurn.toFixed(1)}×` : '—'}
          note={s.totalAgentTurns > 0 ? pluralize(s.totalAgentTurns, 'turn') : 'Requires editor telemetry'}
        />
        <Figure
          label="Tool token cost"
          value={formatMoney(s.estimatedToolTokenTaxUsd)}
          note={`${formatTokens(s.toolSchemaEstTokens + s.toolResultEstTokens)} tokens`}
        />
      </div>
      {hookOutcomes.length > 0 ? (
        <div className="mt-4 border-t border-line pt-3">
          <p className="mb-1 text-caption text-muted">Hooks</p>
          <ul className="grid gap-1.5 text-small">
            {hookOutcomes.slice(0, 4).map((h) => (
              <li key={h.hookName} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-code text-ink" title={h.hookName}>
                  {h.hookName}
                </span>
                {h.deniedCount > 0 ? <Chip tone="bad">{num(h.deniedCount)} denied</Chip> : null}
                <span className="font-mono-tabular font-semibold text-ink">{num(h.invocations)}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Card>
  );
}

/** What agents do with tools, which ones fail, and where they run. */
export function ToolsView(props: {
  data: Data;
  diagnostics?: Request<ToolDeepDiveDiagnosticsResponse>;
  category: 'all' | ToolCategory;
  source: 'all' | ToolTelemetrySource;
  search: string;
  onFilter: (next: RouteParams) => void;
  sort: ToolSort;
  onSort: (sort: ToolSort) => void;
  page: number;
  pageSize: number;
  onPage: (page: number) => void;
  onPageSize: (size: number) => void;
}) {
  const { data, diagnostics, category, source, search, onFilter } = props;
  const { access, can } = useSession();
  const { coverage } = data;
  const maySet = canOpenPage('settings', access);
  const settings = (
    <Link to={{ page: 'settings', view: 'data' }} className={linkClass}>
      Settings
    </Link>
  );

  const [activeTraceId, setActiveTraceId] = useState<string | null>(null);
  const [inspectingKey, setInspectingKey] = useState<string | null>(null);
  const [inspectNotice, setInspectNotice] = useState<string | null>(null);

  const handleInspectLoop = useCallback(
    async (row: ToolRetryLoopRow) => {
      const key = `${row.conversationId}:${row.toolName}`;
      setInspectingKey(key);
      setInspectNotice(null);
      try {
        if (can.canViewFinopsAndToolAudit) {
          const logs = await getToolLogsPage({
            userId: row.userId,
            search: row.toolName,
            from: row.firstTs,
            to: row.lastTs,
            page: 1,
            pageSize: 10,
          });
          const withTrace = logs.items.find((ev) => Boolean(ev.traceId));
          if (withTrace?.traceId) {
            setActiveTraceId(withTrace.traceId);
            return;
          }
        }
        if (can.canViewOrgAndFinops && row.userId) {
          const sessions = await getDeepDiveSessions({
            scopeType: 'user',
            scopeId: row.userId,
            search: row.conversationId,
            page: 1,
            pageSize: 5,
          });
          const matched =
            sessions.items.find((s) => s.conversationId === row.conversationId && s.sampleTraceId) ??
            sessions.items.find((s) => Boolean(s.sampleTraceId));
          if (matched?.sampleTraceId) {
            setActiveTraceId(matched.sampleTraceId);
            return;
          }
        }
        setInspectNotice(
          `No recorded request trace was found for ${row.toolName} in conversation ${shortConversation(row.conversationId)}.`,
        );
      } catch {
        setInspectNotice(
          `Unable to load request trace for ${row.toolName} right now. Try again in a moment.`,
        );
      } finally {
        setInspectingKey(null);
      }
    },
    [can.canViewFinopsAndToolAudit, can.canViewOrgAndFinops],
  );

  if (data.summary.totalInvocations <= 0) {
    const filtered = category !== 'all' || source !== 'all' || search !== '';
    return (
      <div data-testid="adoption-tools-empty">
        <Grid>
          {diagnostics?.data ? (
            <TelemetryCoverageCard coverage={diagnostics.data.coverage} loading={diagnostics.loading} />
          ) : null}
          <Card label="Tools">
            <EmptyArt
              scene={filtered ? 'search' : 'chart'}
              title={filtered ? 'No tool calls match' : 'No tool calls yet'}
              detail={filtered ? 'Remove a filter to see more.' : 'Files, terminals, browsers and MCP servers appear here once agents use them.'}
              action={
                filtered ? (
                  <button type="button" onClick={() => onFilter({ q: undefined, kind: undefined, source: undefined })} className="ledger-btn-secondary">
                    Clear filters
                  </button>
                ) : maySet ? (
                  settings
                ) : undefined
              }
            />
          </Card>
        </Grid>
      </div>
    );
  }

  const diag = diagnostics?.data ?? null;

  return (
    <div data-testid="adoption-tools-view">
      {coverage.truncated ? (
        <p data-testid="tools-truncated-notice" className="mb-3 text-small text-muted">
          Showing the most recent 20,000 tool calls. Select a shorter period or narrower scope for exact totals.
        </p>
      ) : null}
      <Grid>
        {diag ? (
          <TelemetryCoverageCard coverage={diag.coverage} loading={diagnostics?.loading} />
        ) : diagnostics?.loading ? (
          <Card span={12} label="Editor telemetry coverage">
            <Skeleton className="h-[118px] w-full" />
          </Card>
        ) : null}

        <DailyCard data={data} />
        <MixCard data={data} category={category} onFilter={onFilter} />
        <RankCard data={data} />
        <McpCard data={data} />
        <ClientsCard data={data} settingsLink={maySet ? settings : undefined} />

        {diagnostics?.error && !diag ? (
          <Card span={12} title="Deep-dive tool diagnostics">
            <LoadError
              what="Tool diagnostics"
              detail={diagnostics.error}
              onRetry={diagnostics.reload}
            />
          </Card>
        ) : diag ? (
          <>
            <McpReliabilityQuadrantCard
              points={diag.mcpQuadrant}
              span={7}
              onSelectServer={(server) => onFilter({ q: server })}
            />
            <ToolErrorParetoCard rows={diag.toolErrorCodes} span={5} />
            <SchemaBloatCard
              schemaBloat={diag.schemaBloat}
              mcpQuadrant={diag.mcpQuadrant}
              topTools={data.topTools}
            />
            <ToolRetryLoopsCard
              rows={diag.retryLoops}
              inspectingConversationId={inspectingKey}
              inspectNotice={inspectNotice}
              onInspectLoop={handleInspectLoop}
            />
            <ProgrammingLanguageCard rows={diag.languageUsage} span={6} />
            <TurnTerminationCard rows={diag.terminationReasons} span={6} />
            <ModelToolMatrixCard cells={diag.modelToolMatrix} span={12} />
          </>
        ) : diagnostics?.loading ? (
          <>
            <Card span={7} label="Loading MCP server quadrant">
              <Skeleton className="h-[300px] w-full" />
            </Card>
            <Card span={5} label="Loading tool failure causes">
              <Skeleton className="h-[300px] w-full" />
            </Card>
          </>
        ) : null}

        <ToolTableCard {...props} />
      </Grid>

      <TraceWaterfallDrawer traceId={activeTraceId} onClose={() => setActiveTraceId(null)} />
    </div>
  );
}
