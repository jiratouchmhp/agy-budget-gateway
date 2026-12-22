import { useState } from 'react';
import type {
  DisplayCurrency,
  ToolCategory,
  ToolTelemetrySource,
} from '@agy/shared';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Info,
  Search,
  Terminal,
} from 'lucide-react';
import type { ExtendedToolUsageAnalyticsResponse } from '../../api/client';
import { cn } from '../../utils/cn';
import {
  formatDisplayCurrency,
  formatLatency,
  formatPercent,
  formatTokens,
  formatUsdSubtitle,
} from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import {
  McpAndWorkflowHealthCard,
  ToolCategoryMixCard,
  ToolDailyTrendPanel,
  TopToolsLeaderboardCard,
} from '../charts/ToolUsageCharts';

type BreakdownView = 'tools' | 'mcp' | 'scope';

interface ToolsUsageTabProps {
  data: ExtendedToolUsageAnalyticsResponse;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  categoryFilter: 'all' | ToolCategory;
  onCategoryFilterChange: (cat: 'all' | ToolCategory) => void;
  sourceFilter: 'all' | ToolTelemetrySource;
  onSourceFilterChange: (src: 'all' | ToolTelemetrySource) => void;
  search: string;
  onSearchChange: (val: string) => void;
  sortBy: 'invocations_desc' | 'spend_desc' | 'error_rate_desc' | 'latency_desc' | 'name_asc';
  onSortByChange: (
    val: 'invocations_desc' | 'spend_desc' | 'error_rate_desc' | 'latency_desc' | 'name_asc',
  ) => void;
  page: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  onExportCsv: () => void;
  onOpenToolAuditLogs: () => void;
}

export function ToolsUsageTab({
  data,
  displayCurrency,
  exchangeRateToUsd,
  categoryFilter,
  onCategoryFilterChange,
  sourceFilter,
  onSourceFilterChange,
  search,
  onSearchChange,
  sortBy,
  onSortByChange,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  onExportCsv,
  onOpenToolAuditLogs,
}: ToolsUsageTabProps) {
  const [tableView, setTableView] = useState<BreakdownView>('tools');
  const [otelHelpOpen, setOtelHelpOpen] = useState(!data.coverage.clientOtlpActive);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const isUsd = !displayCurrency || displayCurrency === 'USD';
  const currencyCode = displayCurrency ?? 'USD';
  const fmtMoney = (usd: number, usdDecimals?: number) =>
    formatDisplayCurrency(usd, {
      currency: displayCurrency,
      rate: exchangeRateToUsd,
      decimals: isUsd ? usdDecimals : undefined,
    });

  const { summary, coverage } = data;
  const otlpSnippet = [
    `export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT="${coverage.otlpEndpointUrl}"`,
    `export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL="http/json"`,
    `export ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer \${AGY_LLM_GATEWAY_API_KEY}"`,
  ].join('\n');

  async function handleCopyOtlp() {
    try {
      await navigator.clipboard.writeText(otlpSnippet);
      setCopiedSnippet(true);
      window.setTimeout(() => setCopiedSnippet(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  }

  return (
    <div className="space-y-5" data-testid="tools-usage-tab">
      {/* Quiet Dual-Layer Telemetry Coverage Strip */}
      <div className="rounded-xl border border-line bg-card px-4 py-3 shadow-[0_1px_3px_rgb(2_6_23/0.03)]">
        <div className="flex flex-wrap items-center justify-between gap-3 text-[12.5px]">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 font-medium text-ink">
              <span
                className={cn(
                  'size-2 rounded-full',
                  coverage.gatewayWireActive ? 'bg-positive' : 'bg-previous',
                )}
              />
              Layer 1: Gateway Wire
              <span className="font-mono-tabular text-muted">
                ({coverage.gatewayWireEvents.toLocaleString()} events · Always On)
              </span>
            </span>

            <span className="text-line">|</span>

            <span className="inline-flex items-center gap-1.5 font-medium text-ink">
              <span
                className={cn(
                  'size-2 rounded-full',
                  coverage.clientOtlpActive ? 'bg-blue-4' : 'bg-status-alert',
                )}
              />
              Layer 2: Antigravity Client OTLP
              <span className="font-mono-tabular text-muted">
                ({coverage.clientOtlpEvents.toLocaleString()} events · {coverage.clientOtlpUsers}{' '}
                active users)
              </span>
            </span>

            {coverage.deduplicatedCount > 0 ? (
              <span className="rounded-md bg-well px-2 py-0.5 font-mono-tabular text-[11px] text-mid">
                {coverage.deduplicatedCount.toLocaleString()} coalesced by tool_call_id
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onOpenToolAuditLogs}
              className="text-[12px] font-medium text-plot hover:underline"
            >
              Inspect tool event logs →
            </button>
            <button
              type="button"
              onClick={() => setOtelHelpOpen((o) => !o)}
              className="inline-flex items-center gap-1 rounded-lg border border-line bg-paper px-2.5 py-1 text-[11.5px] font-medium text-mid hover:text-ink"
            >
              {otelHelpOpen ? (
                <ChevronDown className="size-3.5" />
              ) : (
                <ChevronRight className="size-3.5" />
              )}
              Client OTLP setup
            </button>
          </div>
        </div>

        {coverage.truncated ? (
          <div
            data-testid="tools-truncated-notice"
            className="mt-2.5 flex items-center gap-2 rounded-lg border border-line bg-paper px-3 py-2 text-[11.5px] text-mid"
          >
            <Info className="size-3.5 shrink-0 text-plot" strokeWidth={1.75} />
            <span>
              Showing the most recent <strong className="font-mono-tabular text-ink">20,000</strong>{' '}
              tool events in this window. Narrow the date range or scope for exact totals across
              high-volume periods.
            </span>
          </div>
        ) : null}

        {otelHelpOpen ? (
          <div className="mt-3 rounded-lg border border-line bg-paper p-3 text-[12px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="flex items-center gap-1.5 font-medium text-ink">
                <Terminal className="size-3.5 text-plot" />
                Enable native Antigravity Client OTLP (`agy &gt;= 1.5.31`) for exact tool duration,
                errors, hooks &amp; session turn depth (metadata only — zero code/prompts):
              </p>
              <button
                type="button"
                onClick={() => void handleCopyOtlp()}
                className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2 py-1 text-[11.5px] font-medium text-ink hover:bg-well"
              >
                {copiedSnippet ? <Check className="size-3.5 text-positive" /> : <Copy className="size-3.5" />}
                {copiedSnippet ? 'Copied' : 'Copy snippet'}
              </button>
            </div>
            <pre className="mt-2 overflow-x-auto rounded-md border border-line bg-card p-2.5 font-mono-tabular text-[11.5px] text-ink">
              {otlpSnippet}
            </pre>
          </div>
        ) : null}
      </div>

      {/* 5 Executive KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <div className="rounded-xl border border-line bg-card p-5 shadow-[0_2px_8px_rgb(2_6_23/0.04)]">
          <p className="text-[12px] font-medium text-mid">Total tool invocations</p>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink">
              {summary.totalInvocations.toLocaleString()}
            </span>
            {summary.invocationsDeltaPct !== null ? (
              <span className="rounded bg-well px-1.5 py-0.5 font-mono-tabular text-[11px] font-semibold text-mid">
                {summary.invocationsDeltaPct >= 0 ? '+' : ''}
                {summary.invocationsDeltaPct.toFixed(0)}%
              </span>
            ) : null}
          </div>
          <p className="mt-1.5 text-[11.5px] text-muted">
            {summary.builtinInvocations.toLocaleString()} built-in ·{' '}
            {summary.mcpInvocations.toLocaleString()} MCP
          </p>
        </div>

        <div className="rounded-xl border border-line bg-card p-5 shadow-[0_2px_8px_rgb(2_6_23/0.04)]">
          <p className="text-[12px] font-medium text-mid">Tool success rate</p>
          <p className="mt-2 font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink">
            {formatPercent(summary.successRatePct)}
          </p>
          <p className="mt-1.5 text-[11.5px] text-muted">
            {summary.errorCount} err · {summary.deniedCount} denied · {summary.canceledCount} canceled
          </p>
        </div>

        <div className="rounded-xl border border-line bg-card p-5 shadow-[0_2px_8px_rgb(2_6_23/0.04)]">
          <p className="text-[12px] font-medium text-mid">Tool schema &amp; result tax</p>
          <p
            title={formatUsdSubtitle(summary.estimatedToolTokenTaxUsd, 3) ?? undefined}
            className="mt-2 font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink"
          >
            {fmtMoney(summary.estimatedToolTokenTaxUsd, 3)}
          </p>
          <p className="mt-1.5 text-[11.5px] text-muted">
            {formatTokens(summary.toolSchemaEstTokens + summary.toolResultEstTokens)} tok
            {summary.toolTokenTaxSharePct !== null
              ? ` (${summary.toolTokenTaxSharePct.toFixed(1)}% of input)`
              : ''}
          </p>
        </div>

        <div className="rounded-xl border border-line bg-card p-5 shadow-[0_2px_8px_rgb(2_6_23/0.04)]">
          <p className="text-[12px] font-medium text-mid">Calls / turn &amp; median time</p>
          <p className="mt-2 font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink">
            {summary.avgToolsPerInferenceTurn.toFixed(2)}×
          </p>
          <p className="mt-1.5 text-[11.5px] text-muted">
            {summary.p50DurationMs !== null
              ? `p50 ${formatLatency(summary.p50DurationMs)} · p95 ${formatLatency(summary.p95DurationMs ?? 0)}`
              : 'Enable Client OTLP for latency'}
          </p>
        </div>

        <div className="rounded-xl border border-line bg-card p-5 shadow-[0_2px_8px_rgb(2_6_23/0.04)]">
          <p className="text-[12px] font-medium text-mid">Active MCP servers</p>
          <p className="mt-2 font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink">
            {summary.activeMcpServers}
          </p>
          <p className="mt-1.5 text-[11.5px] text-muted">
            {summary.distinctToolsUsed} distinct tools · {summary.hookDeniedCount} hook denials
          </p>
        </div>
      </div>

      {/* 2x2 Pocket Studio Charts Grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <ToolDailyTrendPanel
          dailyTrend={data.dailyTrend}
          totalInvocations={summary.totalInvocations}
          errorRatePct={100 - summary.successRatePct}
        />
        <ToolCategoryMixCard
          categoryMix={data.categoryMix}
          totalInvocations={summary.totalInvocations}
          mcpSharePct={summary.mcpSharePct}
          activeCategory={categoryFilter}
          onSelectCategory={onCategoryFilterChange}
        />
        <TopToolsLeaderboardCard tools={data.topTools} />
        <McpAndWorkflowHealthCard
          mcpServers={data.mcpServers}
          hookOutcomes={data.hookOutcomes}
          clientFleet={data.clientFleet}
          avgLlmCallsPerAgentTurn={summary.avgLlmCallsPerAgentTurn}
          totalAgentTurns={summary.totalAgentTurns}
        />
      </div>

      {/* Server-Paginated Tool / MCP / Scope Breakdown Table */}
      <section className="rounded-xl border border-line bg-card shadow-[0_2px_8px_rgb(2_6_23/0.04)]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3.5">
          <div
            role="tablist"
            aria-label="Tool breakdown view"
            className="inline-flex rounded-lg bg-well p-0.5 text-[12px]"
          >
            {(
              [
                ['tools', `By tool (${data.tablePagination.totalTools})`],
                ['mcp', `By MCP server (${data.mcpServers.length})`],
                ['scope', `By scope (${data.byScope.length})`],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tableView === id}
                onClick={() => setTableView(id)}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  tableView === id ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="relative flex items-center">
              <Search className="pointer-events-none absolute left-2.5 size-3.5 text-muted" />
              <input
                type="search"
                value={search}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder="Filter tool or MCP server…"
                className="h-8 w-52 rounded-lg border border-line bg-paper pr-2.5 pl-8 text-[12px] text-ink focus:border-plot focus:outline-none"
              />
            </label>

            <select
              aria-label="Filter telemetry layer"
              value={sourceFilter}
              onChange={(e) => onSourceFilterChange(e.target.value as 'all' | ToolTelemetrySource)}
              className="h-8 rounded-lg border border-line bg-card px-2 text-[12px] text-ink focus:border-plot focus:outline-none"
            >
              <option value="all">All layers</option>
              <option value="gateway_wire">Layer 1: Gateway Wire</option>
              <option value="client_otlp">Layer 2: Client OTLP</option>
            </select>

            {tableView === 'tools' ? (
              <select
                aria-label="Sort tools"
                value={sortBy}
                onChange={(e) =>
                  onSortByChange(
                    e.target.value as
                      | 'invocations_desc'
                      | 'spend_desc'
                      | 'error_rate_desc'
                      | 'latency_desc'
                      | 'name_asc',
                  )
                }
                className="h-8 rounded-lg border border-line bg-card px-2 text-[12px] text-ink focus:border-plot focus:outline-none"
              >
                <option value="invocations_desc">Most invoked</option>
                <option value="spend_desc">Highest attributed spend</option>
                <option value="error_rate_desc">Highest error rate</option>
                <option value="latency_desc">Slowest p95 latency</option>
                <option value="name_asc">Name (A–Z)</option>
              </select>
            ) : null}

            <button
              type="button"
              onClick={onExportCsv}
              className="ledger-btn-secondary h-8 text-[12px]"
            >
              <Download className="size-3.5" />
              Export CSV
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          {tableView === 'tools' ? (
            <table className="w-full border-collapse text-left text-[12.5px]">
              <thead>
                <tr className="border-b border-line bg-paper text-[11px] font-semibold tracking-wider text-muted uppercase">
                  <th className="px-5 py-2.5">Tool</th>
                  <th className="px-3 py-2.5">Category / MCP</th>
                  <th className="px-3 py-2.5 text-right">Invocations</th>
                  <th className="px-3 py-2.5 text-right">Success</th>
                  <th className="px-3 py-2.5 text-right">p50 / p95</th>
                  <th className="px-3 py-2.5 text-right">Avg result tok</th>
                  <th className="px-3 py-2.5 text-right">Attributed {currencyCode}</th>
                  <th className="px-3 py-2.5 text-right">Users</th>
                  <th className="px-5 py-2.5 text-right">Layer</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.topTools.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="px-5 py-8 text-center text-[12.5px] text-muted">
                      No tool executions recorded for the selected scope and filters yet.
                    </td>
                  </tr>
                ) : (
                  data.topTools.map((row) => (
                    <tr key={row.toolName} className="hover:bg-paper/75">
                      <td className="px-5 py-2.5 font-mono-tabular font-medium text-ink">
                        {row.toolName}
                      </td>
                      <td className="px-3 py-2.5 text-mid">
                        <span className="capitalize">{row.category.replace('_', ' ')}</span>
                        {row.mcpServer ? (
                          <span className="ml-1.5 rounded bg-blue-1/70 px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-semibold text-blue-5">
                            {row.mcpServer}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular font-semibold text-ink">
                        {row.invocations.toLocaleString()}{' '}
                        <span className="font-normal text-muted">({row.sharePct.toFixed(1)}%)</span>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular">
                        <span
                          className={cn(
                            'font-medium',
                            row.errorRatePct >= 15
                              ? 'text-status-blocked'
                              : row.errorRatePct > 0
                                ? 'text-status-alert'
                                : 'text-positive',
                          )}
                        >
                          {formatPercent(row.successRatePct)}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular text-mid">
                        {row.p50DurationMs !== null
                          ? `${formatLatency(row.p50DurationMs)} / ${formatLatency(row.p95DurationMs ?? row.p50DurationMs)}`
                          : '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular text-mid">
                        {row.avgResultEstTokens > 0 ? formatTokens(row.avgResultEstTokens) : '—'}
                      </td>
                      <td
                        title={formatUsdSubtitle(row.attributedUsd, 4) ?? undefined}
                        className="px-3 py-2.5 text-right font-mono-tabular text-ink"
                      >
                        {fmtMoney(row.attributedUsd, 4)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular text-mid">
                        {row.uniqueUsers}
                      </td>
                      <td className="px-5 py-2.5 text-right">
                        <span
                          className={cn(
                            'rounded px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-medium',
                            row.primarySource === 'client_otlp'
                              ? 'bg-blue-1/70 text-blue-5'
                              : 'bg-well text-mid',
                          )}
                        >
                          {row.primarySource === 'client_otlp' ? 'OTLP' : 'Wire'}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          ) : tableView === 'mcp' ? (
            <table className="w-full border-collapse text-left text-[12.5px]">
              <thead>
                <tr className="border-b border-line bg-paper text-[11px] font-semibold tracking-wider text-muted uppercase">
                  <th className="px-5 py-2.5">MCP Server</th>
                  <th className="px-3 py-2.5">Top tools</th>
                  <th className="px-3 py-2.5 text-right">Invocations</th>
                  <th className="px-3 py-2.5 text-right">Error rate</th>
                  <th className="px-3 py-2.5 text-right">p95 runtime</th>
                  <th className="px-3 py-2.5 text-right">Result tokens</th>
                  <th className="px-3 py-2.5 text-right">Attributed {currencyCode}</th>
                  <th className="px-5 py-2.5 text-right">Users</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.mcpServers.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-5 py-8 text-center text-[12.5px] text-muted">
                      No MCP server invocations recorded in this window yet.
                    </td>
                  </tr>
                ) : (
                  data.mcpServers.map((srv) => (
                    <tr key={srv.mcpServer} className="hover:bg-paper/75">
                      <td className="px-5 py-2.5 font-mono-tabular font-semibold text-ink">
                        {srv.mcpServer}
                      </td>
                      <td className="px-3 py-2.5 font-mono-tabular text-[11.5px] text-mid">
                        {srv.topTools.join(', ')}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular font-semibold text-ink">
                        {srv.invocations.toLocaleString()}{' '}
                        <span className="font-normal text-muted">
                          ({srv.shareOfMcpPct.toFixed(0)}%)
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular text-mid">
                        {formatPercent(srv.errorRatePct)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular text-mid">
                        {srv.p95DurationMs !== null ? formatLatency(srv.p95DurationMs) : '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular text-mid">
                        {formatTokens(srv.resultEstTokens)}
                      </td>
                      <td
                        title={formatUsdSubtitle(srv.attributedUsd, 4) ?? undefined}
                        className="px-3 py-2.5 text-right font-mono-tabular text-ink"
                      >
                        {fmtMoney(srv.attributedUsd, 4)}
                      </td>
                      <td className="px-5 py-2.5 text-right font-mono-tabular text-mid">
                        {srv.uniqueUsers}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          ) : (
            <table className="w-full border-collapse text-left text-[12.5px]">
              <thead>
                <tr className="border-b border-line bg-paper text-[11px] font-semibold tracking-wider text-muted uppercase">
                  <th className="px-5 py-2.5">Scope</th>
                  <th className="px-3 py-2.5">Top tool</th>
                  <th className="px-3 py-2.5 text-right">Invocations</th>
                  <th className="px-3 py-2.5 text-right">MCP calls</th>
                  <th className="px-3 py-2.5 text-right">Error rate</th>
                  <th className="px-3 py-2.5 text-right">Result tokens</th>
                  <th className="px-3 py-2.5 text-right">Attributed {currencyCode}</th>
                  <th className="px-5 py-2.5 text-right">Users</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.byScope.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-5 py-8 text-center text-[12.5px] text-muted">
                      No scope breakdown rows yet.
                    </td>
                  </tr>
                ) : (
                  data.byScope.map((sc) => (
                    <tr key={sc.scopeId} className="hover:bg-paper/75">
                      <td className="px-5 py-2.5">
                        <div className="font-medium text-ink">{sc.scopeName}</div>
                        {sc.subtitle ? (
                          <div className="text-[11px] text-muted">{sc.subtitle}</div>
                        ) : null}
                      </td>
                      <td className="px-3 py-2.5 font-mono-tabular text-[11.5px] text-mid">
                        {sc.topTool ?? '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular font-semibold text-ink">
                        {sc.invocations.toLocaleString()}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular text-mid">
                        {sc.mcpInvocations.toLocaleString()}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular text-mid">
                        {formatPercent(sc.errorRatePct)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular text-mid">
                        {formatTokens(sc.resultEstTokens)}
                      </td>
                      <td
                        title={formatUsdSubtitle(sc.attributedUsd, 4) ?? undefined}
                        className="px-3 py-2.5 text-right font-mono-tabular text-ink"
                      >
                        {fmtMoney(sc.attributedUsd, 4)}
                      </td>
                      <td className="px-5 py-2.5 text-right font-mono-tabular text-mid">
                        {sc.uniqueUsers}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}
        </div>

        {tableView === 'tools' && data.tablePagination.totalTools > pageSize ? (
          <div className="border-t border-line px-5 py-3">
            <PaginationBar
              page={page}
              pageSize={pageSize}
              total={data.tablePagination.totalTools}
              totalPages={data.tablePagination.totalPages}
              onPageChange={onPageChange}
              onPageSizeChange={(next) => {
                onPageSizeChange(next);
                onPageChange(1);
              }}
              itemLabel="tools"
            />
          </div>
        ) : null}
      </section>
    </div>
  );
}
