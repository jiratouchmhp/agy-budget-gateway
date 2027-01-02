import { useMemo, useState } from 'react';
import {
  formatToolCategoryLabel,
  type LanguageUsageRow,
  type McpQuadrantPoint,
  type ModelToolMatrixCell,
  type TerminationReasonRow,
  type ToolCategory,
  type ToolErrorCodeRow,
  type ToolLeaderboardRow,
  type ToolRetryLoopRow,
  type ToolSchemaBloatRow,
  type ToolUsageEvent,
} from '@agy/shared';
import { formatClientSurfaceLabel } from '../costs/costsUtils';
import {
  AlertOctagon,
  Code2,
  Cpu,
  Flag,
  Layers,
  Plug,
  Repeat2,
} from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatDateTime, formatLatency, formatPercent, formatTokens, pluralize } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { BarList, Legend } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { SERIES_COLORS } from '../ui/colors';
import { DonutList } from '../ui/DonutList';
import { EmptyArt } from '../ui/EmptyArt';
import { Face } from '../ui/Face';
import { Segmented } from '../ui/KpiTabs';
import { Table, Th } from '../ui/Table';
import {
  ColumnChart,
  MatrixHeatmap,
  QuadrantScatterChart,
  formatCount,
  formatMoney,
  formatPercentWhole,
  type MatrixAxisItem,
  type MatrixCell,
  type QuadrantScatterPoint,
  type QuadrantTone,
  type DonutPart,
} from '../viz';

const num = (n: number) => Math.round(n).toLocaleString('en-US');

function medianPositive(values: readonly number[]): number {
  const valid = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (valid.length === 0) return 1500;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function shortConversation(id: string): string {
  if (id.length <= 16) return id;
  return `${id.slice(0, 8)}…${id.slice(-6)}`;
}

export function formatTerminationReasonLabel(raw: string): string {
  const key = raw.trim().toLowerCase();
  switch (key) {
    case 'completed':
    case 'stop':
    case 'end_turn':
    case 'normal':
    case 'done':
      return 'Completed normally';
    case 'max_turns':
    case 'max_steps':
    case 'turn_limit':
      return 'Turn limit reached';
    case 'max_tokens':
    case 'length':
      return 'Output token limit';
    case 'user_canceled':
    case 'canceled':
    case 'cancelled':
    case 'aborted':
      return 'Canceled by user';
    case 'tool_error':
    case 'error':
      return 'Stopped on tool error';
    case 'budget_exceeded':
    case 'budget_blocked':
      return 'Blocked by budget cap';
    case 'rate_limited':
      return 'Rate limited';
    case 'timeout':
      return 'Timed out';
    default:
      return raw
        .replace(/[_-]+/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase());
  }
}

export function formatLanguageLabel(raw: string): string {
  const key = raw.trim().toLowerCase();
  const known: Record<string, string> = {
    ts: 'TypeScript',
    typescript: 'TypeScript',
    tsx: 'TypeScript (React)',
    js: 'JavaScript',
    javascript: 'JavaScript',
    jsx: 'JavaScript (React)',
    py: 'Python',
    python: 'Python',
    go: 'Go',
    golang: 'Go',
    rs: 'Rust',
    rust: 'Rust',
    java: 'Java',
    kt: 'Kotlin',
    kotlin: 'Kotlin',
    cs: 'C#',
    csharp: 'C#',
    cpp: 'C++',
    c: 'C',
    rb: 'Ruby',
    ruby: 'Ruby',
    php: 'PHP',
    swift: 'Swift',
    sql: 'SQL',
    sh: 'Shell',
    bash: 'Shell',
    shell: 'Shell',
    yaml: 'YAML',
    yml: 'YAML',
    json: 'JSON',
    md: 'Markdown',
    markdown: 'Markdown',
    tf: 'Terraform',
    hcl: 'Terraform',
    dockerfile: 'Docker',
  };
  if (known[key]) return known[key];
  return raw.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function mcpPointTone(
  latencyMs: number,
  successPct: number,
  xThreshold: number,
  yThreshold: number,
): QuadrantTone {
  const reliable = successPct >= yThreshold;
  const fast = latencyMs <= xThreshold;
  if (reliable && fast) return 'good';
  if (reliable && !fast) return 'warn';
  if (!reliable && fast) return 'hot';
  return 'bad';
}

/**
 * MCP Server Reliability vs Slowest-5% Latency Quadrant (`QuadrantScatterChart`).
 */
export function McpReliabilityQuadrantCard({
  points,
  span = 7,
  onSelectServer,
}: {
  points: readonly McpQuadrantPoint[];
  span?: 7 | 12;
  onSelectServer?: (server: string) => void;
}) {
  const { scatterPoints, xThreshold, yThreshold, measuredCount, bottleneckCount } = useMemo(() => {
    const latencies = points.map((m) => m.p95DurationMs ?? m.p50DurationMs ?? 0);
    const measured = latencies.filter((v) => v > 0).length;
    const xThr = medianPositive(latencies);
    const yThr = 95;

    let bottlenecks = 0;
    const pts: QuadrantScatterPoint[] = points.map((m) => {
      const lat = m.p95DurationMs ?? m.p50DurationMs ?? 0;
      const successPct = Math.max(0, Math.min(100, 100 - m.errorRatePct));
      const tone = mcpPointTone(lat, successPct, xThr, yThr);
      if (tone === 'bad') bottlenecks += 1;
      return {
        id: m.mcpServer,
        label: m.mcpServer,
        x: lat,
        y: Number(successPct.toFixed(1)),
        size: m.invocations,
        tone,
        meta: [
          { label: 'Calls', value: formatCount(m.invocations) },
          { label: 'Failure rate', value: formatPercent(m.errorRatePct) },
          {
            label: 'Typical latency',
            value: m.p50DurationMs !== null ? formatLatency(m.p50DurationMs) : 'Not reported',
          },
          { label: 'Tools', value: `${pluralize(m.distinctTools, 'tool')} · ${pluralize(m.uniqueUsers, 'user')}` },
          { label: 'Avg returned', value: `${formatTokens(m.avgResultEstTokens)} tokens` },
          { label: 'Spend', value: formatMoney(m.attributedUsd) },
        ],
      };
    });

    return {
      scatterPoints: pts,
      xThreshold: xThr,
      yThreshold: yThr,
      measuredCount: measured,
      bottleneckCount: bottlenecks,
    };
  }, [points]);

  const finding =
    points.length === 0
      ? null
      : bottleneckCount > 0
        ? `**${num(bottleneckCount)}** of ${num(points.length)} MCP ${points.length === 1 ? 'server' : 'servers'} sit in the slow and high-failure bottleneck zone.`
        : `**${num(points.length)}** connected MCP ${points.length === 1 ? 'server' : 'servers'} plotted by slowest 5% latency and success rate.`;

  return (
    <Card
      span={span}
      wide
      icon={Plug}
      tone={bottleneckCount > 0 ? 'warn' : 'blue'}
      title="MCP server reliability vs. latency"
      finding={finding}
      info="Horizontal axis shows slowest 5% latency; vertical axis shows call success rate; bubble size reflects total calls."
      testId="tools-mcp-quadrant-card"
    >
      {scatterPoints.length === 0 ? (
        <EmptyArt
          size="sm"
          scene="chart"
          title="No MCP servers called yet"
          detail="Connected servers appear here once agents invoke their tools."
        />
      ) : (
        <div className="space-y-2.5">
          {measuredCount === 0 ? (
            <p className="rounded-xl border border-line bg-well/50 px-3 py-2 text-caption text-mid">
              Server latencies are not reported yet; servers are placed at 0 ms horizontally until editor telemetry is enabled.
            </p>
          ) : null}
          <QuadrantScatterChart
            label="MCP servers by slowest 5% latency and success rate"
            height={292}
            points={scatterPoints}
            xLabel="Slowest 5% latency"
            yLabel="Success rate"
            xFormat={(ms) => (ms > 0 ? formatLatency(ms) : '0 ms')}
            yFormat={formatPercentWhole}
            sizeLabel="Calls"
            sizeFormat={formatCount}
            xThreshold={xThreshold}
            yThreshold={yThreshold}
            quadrantLabels={[
              'Fast and reliable',
              'Slow but reliable',
              'Fast failures',
              'Critical bottlenecks',
            ]}
            onSelect={onSelectServer}
          />
        </div>
      )}
    </Card>
  );
}

/**
 * Tool Failure Error-Code Pareto (`BarList`).
 */
export function ToolErrorParetoCard({
  rows,
  span = 5,
}: {
  rows: readonly ToolErrorCodeRow[];
  span?: 5 | 6 | 12;
}) {
  const totalErrors = useMemo(() => rows.reduce((sum, r) => sum + r.count, 0), [rows]);
  const topRows = useMemo(() => rows.slice(0, 8), [rows]);
  const top = topRows[0];

  const finding =
    totalErrors === 0 || !top
      ? null
      : `**${top.errorCode}** on **${top.toolName}** accounts for **${formatPercent(top.sharePct)}** of recorded tool failures.`;

  return (
    <Card
      span={span}
      wide
      icon={AlertOctagon}
      tone={totalErrors > 0 ? 'bad' : 'good'}
      title="Tool failure causes"
      finding={finding}
      info="Most frequent failure codes across tools and MCP servers, ordered by failure volume."
      testId="tools-error-pareto-card"
    >
      {topRows.length === 0 ? (
        <EmptyArt
          size="sm"
          title="No tool failures recorded"
          detail="When a tool call fails, is denied, or is canceled, its failure code appears here."
        />
      ) : (
        <div className="flex flex-1 flex-col">
          <BarList
            label="Tool failures by error code"
            items={topRows.map((r, idx) => ({
              id: `${r.errorCode}-${r.toolName}-${r.mcpServer ?? idx}`,
              label: `${r.errorCode} · ${r.toolName}${r.mcpServer ? ` (${r.mcpServer})` : ''}`,
              value: r.count,
              display: `${formatCount(r.count)}`,
              right: formatPercent(r.sharePct),
              color: r.status === 'CANCELED' ? 'var(--warn-fill)' : 'var(--bad-fill)',
            }))}
          />
          <p className="mt-auto pt-3 text-caption text-muted">
            {pluralize(totalErrors, 'total failure')} across {pluralize(rows.length, 'distinct error pattern')}.
          </p>
        </div>
      )}
    </Card>
  );
}

/**
 * Consecutive Retry-Loop Diagnostics Table (conversations with >=3 repeated calls to the same tool).
 */
export function ToolRetryLoopsCard({
  rows,
  inspectingConversationId,
  inspectNotice,
  onInspectLoop,
}: {
  rows: readonly ToolRetryLoopRow[];
  inspectingConversationId?: string | null;
  inspectNotice?: string | null;
  onInspectLoop?: (row: ToolRetryLoopRow) => void;
}) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageRows = useMemo(
    () => rows.slice((safePage - 1) * pageSize, safePage * pageSize),
    [rows, safePage, pageSize],
  );
  const totalWasteUsd = useMemo(() => rows.reduce((sum, r) => sum + r.attributedUsd, 0), [rows]);

  return (
    <Card
      span={12}
      wide
      flush
      icon={Repeat2}
      tone={rows.length > 0 ? 'warn' : 'good'}
      title="Consecutive retry loops"
      finding={
        rows.length > 0
          ? `**${num(rows.length)}** ${rows.length === 1 ? 'conversation' : 'conversations'} repeated the same tool 3 or more times (**${formatMoney(totalWasteUsd)}** attributed spend).`
          : null
      }
      info="Highlights agent conversations that called the same tool three or more times consecutively. Select any row to inspect its request trace."
      testId="tools-retry-loops-card"
    >
      {inspectNotice ? (
        <p className="border-t border-line bg-well/40 px-[18px] py-2 text-caption text-mid">
          {inspectNotice}
        </p>
      ) : null}

      {rows.length === 0 ? (
        <div className="p-[18px]">
          <EmptyArt
            size="sm"
            scene="list"
            title="No repeated tool retry loops"
            detail="Conversations that call the same tool 3 or more times in sequence appear here for troubleshooting."
          />
        </div>
      ) : (
        <Table
          bare
          label="Consecutive tool retry loops"
          minWidth={860}
          footer={
            rows.length > pageSize ? (
              <PaginationBar
                page={safePage}
                pageSize={pageSize}
                total={rows.length}
                totalPages={totalPages}
                itemLabel="retry loops"
                onPageChange={setPage}
                onPageSizeChange={(next) => {
                  setPageSize(next);
                  setPage(1);
                }}
              />
            ) : undefined
          }
        >
          <thead>
            <tr>
              <Th>User and conversation</Th>
              <Th>Tool</Th>
              <Th align="right">Attempts</Th>
              <Th align="right">Failures</Th>
              <Th align="right">Returned tokens</Th>
              <Th align="right">Spend</Th>
              <Th align="right">Trace</Th>
            </tr>
          </thead>
          <tbody>
            {pageRows.map((row) => {
              const busy = inspectingConversationId === `${row.conversationId}:${row.toolName}`;
              return (
                <tr
                  key={`${row.conversationId}-${row.toolName}-${row.lastTs}`}
                  data-testid={`retry-loop-row-${row.conversationId}`}
                  onClick={() => onInspectLoop?.(row)}
                  className={onInspectLoop ? 'cursor-pointer' : undefined}
                >
                  <td>
                    <div className="flex items-center gap-2.5">
                      <Face name={row.displayName || row.userEmail} />
                      <div className="min-w-0">
                        <p className="max-w-[200px] truncate font-medium text-ink">
                          {row.displayName || row.userEmail}
                        </p>
                        <p
                          title={`${row.conversationId} · ${row.teamName}`}
                          className="max-w-[220px] truncate font-code text-caption text-muted"
                        >
                          {shortConversation(row.conversationId)} · {row.teamName}
                        </p>
                      </div>
                    </div>
                  </td>
                  <td>
                    <p className="font-code font-semibold text-ink">{row.toolName}</p>
                    <p className="text-caption text-muted">
                      {row.mcpServer ? `${row.mcpServer} · ` : ''}
                      {formatDateTime(row.lastTs)}
                    </p>
                  </td>
                  <td className="text-right font-mono-tabular">
                    <Chip tone={row.attempts >= 6 ? 'bad' : 'warn'}>{num(row.attempts)}×</Chip>
                  </td>
                  <td className="text-right font-mono-tabular whitespace-nowrap">
                    <span className={cn(row.errorCount > 0 ? 'font-semibold text-bad' : 'text-mid')}>
                      {num(row.errorCount)} ({formatPercent(row.errorRatePct)})
                    </span>
                  </td>
                  <td className="text-right font-mono-tabular whitespace-nowrap text-mid">
                    {formatTokens(row.resultEstTokens)}
                  </td>
                  <td className="text-right font-mono-tabular whitespace-nowrap font-semibold text-ink">
                    {formatMoney(row.attributedUsd)}
                  </td>
                  <td className="text-right whitespace-nowrap">
                    <button
                      type="button"
                      disabled={busy || !onInspectLoop}
                      onClick={(e) => {
                        e.stopPropagation();
                        onInspectLoop?.(row);
                      }}
                      className="ledger-btn-secondary ledger-btn-sm"
                    >
                      {busy ? 'Opening…' : 'View trace'}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

type BloatTab = 'schema' | 'results';

/**
 * Schema & Result Token-Bloat Card (`ColumnChart` + `BarList`).
 */
export function SchemaBloatCard({
  schemaBloat,
  mcpQuadrant,
  topTools,
  recentEvents,
}: {
  schemaBloat: readonly ToolSchemaBloatRow[];
  mcpQuadrant: readonly McpQuadrantPoint[];
  topTools?: readonly ToolLeaderboardRow[];
  recentEvents?: readonly ToolUsageEvent[];
}) {
  const [tab, setTab] = useState<BloatTab>('schema');
  const [groupFilter, setGroupFilter] = useState<'all' | ToolSchemaBloatRow['groupType']>('all');

  const availableGroups = useMemo(() => {
    const present = new Set(schemaBloat.map((r) => r.groupType));
    return (['mcp_server', 'model', 'surface', 'team', 'user'] as const).filter((g) => present.has(g));
  }, [schemaBloat]);

  const filteredSchema = useMemo(() => {
    const base =
      groupFilter === 'all' ? schemaBloat : schemaBloat.filter((r) => r.groupType === groupFilter);
    return [...base]
      .sort((a, b) => b.totalSchemaEstTokens - a.totalSchemaEstTokens || b.avgSchemaEstTokens - a.avgSchemaEstTokens)
      .slice(0, 8);
  }, [schemaBloat, groupFilter]);

  const totalSchemaTokens = useMemo(
    () => schemaBloat.reduce((sum, r) => sum + r.totalSchemaEstTokens, 0),
    [schemaBloat],
  );
  const totalSchemaTaxUsd = useMemo(
    () => schemaBloat.reduce((sum, r) => sum + r.estimatedSchemaTaxUsd, 0),
    [schemaBloat],
  );

  const resultRows = useMemo(() => {
    // Combine MCP server result token totals with top tools' estimated result tokens
    const items: Array<{
      id: string;
      label: string;
      kind: string;
      totalTokens: number;
      avgTokens: number;
      invocations: number;
      bytesLabel?: string;
    }> = [];

    // Aggregate measured arg/result bytes by tool name when tool events are available
    const bytesByTool = new Map<string, { argBytes: number; resultBytes: number }>();
    for (const ev of recentEvents ?? []) {
      const cur = bytesByTool.get(ev.toolName) ?? { argBytes: 0, resultBytes: 0 };
      cur.argBytes += ev.argBytes ?? 0;
      cur.resultBytes += ev.resultBytes ?? 0;
      bytesByTool.set(ev.toolName, cur);
    }

    for (const m of mcpQuadrant) {
      if (m.totalResultEstTokens <= 0 && m.avgResultEstTokens <= 0) continue;
      items.push({
        id: `mcp:${m.mcpServer}`,
        label: m.mcpServer,
        kind: 'MCP server',
        totalTokens: m.totalResultEstTokens,
        avgTokens: m.avgResultEstTokens,
        invocations: m.invocations,
      });
    }

    for (const t of topTools ?? []) {
      const totalTok = Math.round((t.avgResultEstTokens ?? 0) * t.invocations);
      const b = bytesByTool.get(t.toolName);
      if (totalTok <= 0 && !b) continue;
      items.push({
        id: `tool:${t.toolName}`,
        label: t.mcpServer ? `${t.toolName} (${t.mcpServer})` : t.toolName,
        kind: 'Tool',
        totalTokens: totalTok,
        avgTokens: Math.round(t.avgResultEstTokens ?? 0),
        invocations: t.invocations,
        bytesLabel:
          b && (b.argBytes > 0 || b.resultBytes > 0)
            ? `${formatBytes(b.argBytes)} args · ${formatBytes(b.resultBytes)} result`
            : undefined,
      });
    }

    return items.sort((a, b) => b.totalTokens - a.totalTokens || b.avgTokens - a.avgTokens).slice(0, 8);
  }, [mcpQuadrant, topTools, recentEvents]);

  const formatSchemaLabel = (row: ToolSchemaBloatRow) =>
    row.groupType === 'surface' ? formatClientSurfaceLabel(row.label) : row.label;

  const groupLabels: Record<ToolSchemaBloatRow['groupType'], string> = {
    mcp_server: 'MCP servers',
    model: 'Models',
    surface: 'Clients',
    team: 'Teams',
    user: 'Users',
  };

  const finding =
    totalSchemaTokens > 0
      ? `Tool definitions added **${formatTokens(totalSchemaTokens)}** schema tokens (estimated **${formatMoney(totalSchemaTaxUsd)}** input overhead).`
      : resultRows.length > 0
        ? `**${resultRows[0].label}** returned the largest tool payload footprint (**${formatTokens(resultRows[0].totalTokens)}** tokens).`
        : null;

  return (
    <Card
      span={12}
      wide
      icon={Layers}
      title="Schema and result token footprint"
      finding={finding}
      info="Shows input tokens consumed by declared tool schemas alongside tokens and payload sizes returned by tool executions."
      action={
        <Segmented
          label="Token footprint view"
          testId="tools-bloat-tab"
          value={tab}
          onChange={setTab}
          options={[
            { id: 'schema', label: 'Declared schemas' },
            { id: 'results', label: 'Returned payloads' },
          ]}
        />
      }
      testId="tools-schema-bloat-card"
    >
      {tab === 'schema' ? (
        filteredSchema.length === 0 ? (
          <EmptyArt
            size="sm"
            title="No tool schema overhead recorded yet"
            detail="Schema token estimates appear once requests declare MCP or built-in tool definitions."
          />
        ) : (
          <div className="space-y-4">
            {availableGroups.length > 1 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setGroupFilter('all')}
                  className={cn(
                    'rounded-lg border px-2.5 py-1 text-caption font-medium transition-colors',
                    groupFilter === 'all'
                      ? 'border-plot bg-accent-subtle text-plot'
                      : 'border-line bg-card text-mid hover:text-ink',
                  )}
                >
                  All groups
                </button>
                {availableGroups.map((g) => (
                  <button
                    key={g}
                    type="button"
                    onClick={() => setGroupFilter(g)}
                    className={cn(
                      'rounded-lg border px-2.5 py-1 text-caption font-medium transition-colors',
                      groupFilter === g
                        ? 'border-plot bg-accent-subtle text-plot'
                        : 'border-line bg-card text-mid hover:text-ink',
                    )}
                  >
                    {groupLabels[g]}
                  </button>
                ))}
              </div>
            ) : null}

            <div className="grid gap-5 lg:grid-cols-12">
              <div className="min-w-0 lg:col-span-7">
                <p className="mb-2 text-small font-medium text-ink">
                  Average schema tokens per request
                </p>
                <ColumnChart
                  label="Average tool schema tokens per request"
                  height={220}
                  x={filteredSchema.map(formatSchemaLabel)}
                  titles={filteredSchema.map(
                    (r) =>
                      `${formatSchemaLabel(r)} (${r.avgDeclaredTools.toFixed(1)} avg tools, max ${r.maxDeclaredTools})`,
                  )}
                  series={[
                    {
                      id: 'avg-schema',
                      label: 'Avg schema tokens',
                      values: filteredSchema.map((r) => r.avgSchemaEstTokens),
                      color: 'var(--viz-1)',
                    },
                  ]}
                  format={formatTokens}
                  topLabels
                  track
                  table={{
                    columns: [
                      { label: 'Group', align: 'left' },
                      { label: 'Avg tools', align: 'right' },
                      { label: 'Avg schema tokens', align: 'right' },
                      { label: 'Total schema tokens', align: 'right' },
                      { label: 'Estimated schema cost', align: 'right' },
                    ],
                    rows: filteredSchema.map((r) => [
                      formatSchemaLabel(r),
                      r.avgDeclaredTools.toFixed(1),
                      formatTokens(r.avgSchemaEstTokens),
                      formatTokens(r.totalSchemaEstTokens),
                      formatMoney(r.estimatedSchemaTaxUsd),
                    ]),
                  }}
                />
              </div>

              <div className="min-w-0 lg:col-span-5">
                <p className="mb-2 text-small font-medium text-ink">
                  Total schema tokens and estimated cost
                </p>
                <BarList
                  label="Total schema tokens by group"
                  items={filteredSchema.map((r) => ({
                    id: `${r.groupType}:${r.groupKey}`,
                    label: `${formatSchemaLabel(r)} (${pluralize(Math.round(r.avgDeclaredTools), 'tool')})`,
                    value: r.totalSchemaEstTokens,
                    display: formatTokens(r.totalSchemaEstTokens),
                    right: formatMoney(r.estimatedSchemaTaxUsd),
                    color: 'var(--viz-2)',
                  }))}
                />
              </div>
            </div>
          </div>
        )
      ) : resultRows.length === 0 ? (
        <EmptyArt
          size="sm"
          title="No tool payload sizes recorded yet"
          detail="Returned token and payload size estimates appear once tools return results."
        />
      ) : (
        <div className="grid gap-5 lg:grid-cols-12">
          <div className="min-w-0 lg:col-span-7">
            <p className="mb-2 text-small font-medium text-ink">
              Total returned result tokens by tool or MCP server
            </p>
            <ColumnChart
              label="Total returned tool result tokens"
              height={220}
              x={resultRows.map((r) => r.label)}
              titles={resultRows.map(
                (r) =>
                  `${r.label} · ${formatTokens(r.avgTokens)} avg / call${r.bytesLabel ? ` · ${r.bytesLabel}` : ''}`,
              )}
              series={[
                {
                  id: 'result-tokens',
                  label: 'Returned tokens',
                  values: resultRows.map((r) => r.totalTokens),
                  color: 'var(--viz-3)',
                },
              ]}
              format={formatTokens}
              topLabels
              track
            />
          </div>
          <div className="min-w-0 lg:col-span-5">
            <p className="mb-2 text-small font-medium text-ink">
              Average payload per call
            </p>
            <BarList
              label="Average returned tokens per tool call"
              items={resultRows.map((r) => ({
                id: r.id,
                label: r.bytesLabel ? `${r.label} (${r.bytesLabel})` : r.label,
                value: r.avgTokens,
                display: `${formatTokens(r.avgTokens)} tokens`,
                right: `${formatCount(r.invocations)}×`,
                color: 'var(--viz-3)',
              }))}
            />
          </div>
        </div>
      )}
    </Card>
  );
}

/**
 * Programming Language Usage (`DonutList`).
 */
export function ProgrammingLanguageCard({
  rows,
  span = 6,
}: {
  rows: readonly LanguageUsageRow[];
  span?: 6 | 12;
}) {
  const { parts, totalCalls, top } = useMemo(() => {
    const sorted = [...rows]
      .filter((r) => r.invocations > 0)
      .sort((a, b) => b.invocations - a.invocations);
    const total = sorted.reduce((sum, r) => sum + r.invocations, 0);
    const head = sorted.slice(0, 6);
    const tail = sorted.slice(6);
    const tailCalls = tail.reduce((sum, r) => sum + r.invocations, 0);

    const donutParts: DonutPart[] = head.map((r, i) => ({
      id: r.language,
      label: formatLanguageLabel(r.language),
      value: r.invocations,
      color: SERIES_COLORS[i % SERIES_COLORS.length],
      display: `${formatCount(r.invocations)} (${formatPercentWhole(r.sharePct)})`,
    }));

    if (tailCalls > 0) {
      donutParts.push({
        id: 'other',
        label: 'Other languages',
        value: tailCalls,
        color: 'var(--viz-0)',
        display: `${formatCount(tailCalls)} (${formatPercentWhole(total > 0 ? (100 * tailCalls) / total : 0)})`,
      });
    }

    return { parts: donutParts, totalCalls: total, top: sorted[0] ?? null };
  }, [rows]);

  const finding =
    totalCalls > 0 && top
      ? `**${formatLanguageLabel(top.language)}** leads detected code activity at **${formatPercent(top.sharePct)}** of language-tagged tool calls.`
      : null;

  return (
    <Card
      span={span}
      icon={Code2}
      title="Programming languages"
      finding={finding}
      info="Detected from editor tool telemetry without recording file paths or source code."
      testId="tools-language-usage-card"
    >
      {parts.length === 0 ? (
        <EmptyArt
          size="sm"
          title="No programming languages reported yet"
          detail="Language breakdowns appear once editors report code tool telemetry."
        />
      ) : (
        <DonutList
          label="Tool calls by programming language"
          parts={parts}
          centre={
            <>
              <span className="text-title font-semibold">{formatCount(totalCalls)}</span>
              <span className="text-caption text-muted">tagged calls</span>
            </>
          }
        />
      )}
    </Card>
  );
}

/**
 * Agent Turn Termination Reasons (`BarList`).
 */
export function TurnTerminationCard({
  rows,
  span = 6,
}: {
  rows: readonly TerminationReasonRow[];
  span?: 6 | 12;
}) {
  const sorted = useMemo(
    () => [...rows].filter((r) => r.turnCount > 0).sort((a, b) => b.turnCount - a.turnCount),
    [rows],
  );
  const totalTurns = useMemo(() => sorted.reduce((sum, r) => sum + r.turnCount, 0), [sorted]);
  const top = sorted[0];

  const colorForReason = (reason: string) => {
    const k = reason.toLowerCase();
    if (/complete|stop|end_turn|normal|done/.test(k)) return 'var(--good-fill)';
    if (/error|block|fail|timeout/.test(k)) return 'var(--bad-fill)';
    if (/cancel|limit|max_/.test(k)) return 'var(--warn-fill)';
    return 'var(--viz-1)';
  };

  return (
    <Card
      span={span}
      icon={Flag}
      title="Agent turn completions"
      finding={
        totalTurns > 0 && top
          ? `**${formatPercent(top.sharePct)}** of ${formatCount(totalTurns)} agent turns ended with: **${formatTerminationReasonLabel(top.terminationReason)}**.`
          : null
      }
      info="Shows how multi-step agent turns ended, including normal completions, cancellations, turn limits, and errors."
      testId="tools-termination-reasons-card"
    >
      {sorted.length === 0 ? (
        <EmptyArt
          size="sm"
          title="No agent turn summaries yet"
          detail="Turn completion reasons appear once editor telemetry reports agent turns."
        />
      ) : (
        <div className="flex flex-1 flex-col">
          <BarList
            label="Agent turns by completion reason"
            items={sorted.slice(0, 7).map((r) => ({
              id: r.terminationReason,
              label:
                r.avgGeneratorInvocations !== null
                  ? `${formatTerminationReasonLabel(r.terminationReason)} (${r.avgGeneratorInvocations.toFixed(1)} calls/turn)`
                  : formatTerminationReasonLabel(r.terminationReason),
              value: r.turnCount,
              display: formatCount(r.turnCount),
              right: formatPercent(r.sharePct),
              color: colorForReason(r.terminationReason),
            }))}
          />
          <Legend
            className="mt-auto pt-4"
            items={[
              { label: 'Normal', color: 'var(--good-fill)' },
              { label: 'Limit or canceled', color: 'var(--warn-fill)' },
              { label: 'Error or stopped', color: 'var(--bad-fill)' },
            ]}
          />
        </div>
      )}
    </Card>
  );
}

/**
 * Served Model × Tool Category Matrix (`MatrixHeatmap`).
 */
export function ModelToolMatrixCard({
  cells: rawCells,
  span = 12,
}: {
  cells: readonly ModelToolMatrixCell[];
  span?: 12;
}) {
  const [metric, setMetric] = useState<'calls' | 'errorRate'>('calls');

  const matrix = useMemo(() => {
    if (rawCells.length === 0) return null;

    const modelTotals = new Map<string, { label: string; calls: number; errors: number; usd: number }>();
    const catTotals = new Map<ToolCategory, { calls: number; errors: number }>();
    const byPair = new Map<string, ModelToolMatrixCell>();

    for (const c of rawCells) {
      const m = modelTotals.get(c.modelId) ?? {
        label: c.displayName || c.modelId,
        calls: 0,
        errors: 0,
        usd: 0,
      };
      m.calls += c.invocations;
      m.errors += c.errorCount;
      m.usd += c.attributedUsd;
      modelTotals.set(c.modelId, m);

      const ct = catTotals.get(c.toolCategory) ?? { calls: 0, errors: 0 };
      ct.calls += c.invocations;
      ct.errors += c.errorCount;
      catTotals.set(c.toolCategory, ct);

      const pairKey = `${c.modelId}\u0000${c.toolCategory}`;
      const existing = byPair.get(pairKey);
      if (!existing) {
        byPair.set(pairKey, { ...c });
      } else {
        const invocations = existing.invocations + c.invocations;
        const errorCount = existing.errorCount + c.errorCount;
        byPair.set(pairKey, {
          ...existing,
          invocations,
          errorCount,
          errorRatePct: invocations > 0 ? (100 * errorCount) / invocations : 0,
          attributedUsd: existing.attributedUsd + c.attributedUsd,
        });
      }
    }

    const rows: MatrixAxisItem[] = [...modelTotals.entries()]
      .sort((a, b) => b[1].calls - a[1].calls)
      .slice(0, 10)
      .map(([modelId, info]) => ({
        key: modelId,
        label: info.label,
        subtitle: formatMoney(info.usd),
        summary:
          metric === 'calls'
            ? formatCount(info.calls)
            : info.calls > 0
              ? formatPercent((100 * info.errors) / info.calls)
              : '0%',
      }));

    const cols: MatrixAxisItem[] = [...catTotals.entries()]
      .sort((a, b) => b[1].calls - a[1].calls)
      .map(([cat, info]) => ({
        key: cat,
        label: formatToolCategoryLabel(cat),
        summary:
          metric === 'calls'
            ? formatCount(info.calls)
            : info.calls > 0
              ? formatPercent((100 * info.errors) / info.calls)
              : '0%',
      }));

    const matrixCells: MatrixCell[] = [];
    for (const r of rows) {
      for (const c of cols) {
        const hit = byPair.get(`${r.key}\u0000${c.key}`);
        if (!hit || hit.invocations <= 0) {
          matrixCells.push({
            rowKey: r.key,
            colKey: c.key,
            value: null,
            display: '—',
          });
          continue;
        }
        matrixCells.push({
          rowKey: r.key,
          colKey: c.key,
          value: metric === 'calls' ? hit.invocations : hit.errorRatePct,
          display:
            metric === 'calls'
              ? formatCount(hit.invocations)
              : formatPercentWhole(hit.errorRatePct),
          meta: [
            { label: 'Calls', value: formatCount(hit.invocations) },
            { label: 'Failures', value: `${formatCount(hit.errorCount)} (${formatPercent(hit.errorRatePct)})` },
            ...(hit.avgDurationMs !== null
              ? [{ label: 'Avg latency', value: formatLatency(hit.avgDurationMs) }]
              : []),
            { label: 'Attributed spend', value: formatMoney(hit.attributedUsd) },
          ],
        });
      }
    }

    return { rows, cols, cells: matrixCells };
  }, [rawCells, metric]);

  return (
    <Card
      span={span}
      wide
      icon={Cpu}
      title="Models by tool category"
      finding={
        matrix
          ? `Comparing **${num(matrix.rows.length)}** active ${matrix.rows.length === 1 ? 'model' : 'models'} across **${num(matrix.cols.length)}** ${matrix.cols.length === 1 ? 'tool category' : 'tool categories'}.`
          : null
      }
      info="Shows which active models drive each tool category and where tool failure rates concentrate."
      action={
        <Segmented
          label="Matrix metric"
          testId="model-tool-matrix-metric"
          value={metric}
          onChange={setMetric}
          options={[
            { id: 'calls', label: 'Calls' },
            { id: 'errorRate', label: 'Failure rate' },
          ]}
        />
      }
      testId="tools-model-category-matrix-card"
    >
      {!matrix ? (
        <EmptyArt
          size="sm"
          title="No model-to-tool correlations yet"
          detail="This matrix populates once tool calls are matched with active models."
        />
      ) : (
        <MatrixHeatmap
          label="Active models versus tool categories"
          rows={matrix.rows}
          cols={matrix.cols}
          cells={matrix.cells}
          tone={metric === 'errorRate' ? 'risk' : 'cobalt'}
          maxValue={metric === 'errorRate' ? 100 : undefined}
          valueLabel={metric === 'calls' ? 'Tool calls' : 'Failure rate'}
          format={metric === 'calls' ? formatCount : (v) => formatPercent(v)}
          showRowSummary
          showColSummary
          rowSummaryLabel={metric === 'calls' ? 'Total' : 'Avg failure rate'}
          colSummaryLabel={metric === 'calls' ? 'Total' : 'Avg failure rate'}
        />
      )}
    </Card>
  );
}
