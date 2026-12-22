import { useState } from 'react';
import type { DisplayCurrency, ToolCategory, ToolTelemetrySource } from '@agy/shared';
import { Search } from 'lucide-react';
import type { ExtendedToolUsageAnalyticsResponse } from '../../api/client';
import { Link } from '../../router';
import { canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import {
  formatLatency,
  formatPercent,
  formatTokens,
  formatUsdSubtitle,
} from '../../utils/format';
import {
  McpAndWorkflowHealthCard,
  ToolCategoryMixCard,
  ToolDailyTrendPanel,
  TopToolsLeaderboardCard,
  formatToolCategoryLabel,
} from '../charts/ToolUsageCharts';
import { formatTableMoney, formatUnitMoney } from '../finops/finopsFormat';
import { PaginationBar } from '../PaginationBar';
import { EmptyNote, Section, Stat, linkClass } from '../ui/Page';

type BreakdownView = 'tools' | 'mcp' | 'scope';

export function AdoptionToolsView({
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
}: {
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
}) {
  const { access, can } = useSession();
  const [tableView, setTableView] = useState<BreakdownView>('tools');

  const fmtTable = (usd: number) => formatTableMoney(usd, displayCurrency, exchangeRateToUsd);
  const fmtUnit = (usd: number) => formatUnitMoney(usd, displayCurrency, exchangeRateToUsd);

  const { summary, coverage } = data;
  const hasCalls = summary.totalInvocations > 0;
  const filtersActive =
    categoryFilter !== 'all' || sourceFilter !== 'all' || search.trim().length > 0;
  const toolTokens = summary.toolSchemaEstTokens + summary.toolResultEstTokens;
  // A duration of 0 means no run times were reported, not that calls were instantaneous.
  const hasRunTimes =
    summary.p50DurationMs !== null &&
    summary.p50DurationMs > 0 &&
    (summary.p95DurationMs ?? summary.p50DurationMs) > 0;
  const failureRatePct = Math.max(0, 100 - summary.successRatePct);
  const canOpenSettings = canOpenPage('settings', access);

  if (!hasCalls) {
    return (
      <div className="space-y-6" data-testid="adoption-tools-empty">
        <EmptyNote
          title={filtersActive ? 'No tool calls match these filters' : 'No tool calls yet'}
          body={
            filtersActive
              ? 'Clear your category, source, or search filter to see all recorded tool calls.'
              : 'Tool usage, MCP server activity, failure rates, and median durations appear here once people run tools in their editor.'
          }
          action={
            filtersActive ? (
              <button
                type="button"
                onClick={() => {
                  onCategoryFilterChange('all');
                  onSourceFilterChange('all');
                  onSearchChange('');
                }}
                className="ledger-btn-secondary"
              >
                Clear filters
              </button>
            ) : canOpenSettings ? (
              <Link to={{ page: 'settings', view: 'data' }} className={linkClass}>
                Check usage data settings
              </Link>
            ) : undefined
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-8" data-testid="adoption-tools-view">
      {/* Top 4 summary figures */}
      <section
        aria-label="Tool usage summary"
        className="grid grid-cols-1 gap-6 border-y border-line py-6 sm:grid-cols-2 lg:grid-cols-4"
      >
        <Stat
          label="Tool calls"
          value={summary.totalInvocations.toLocaleString('en-US')}
          note={`${summary.builtinInvocations.toLocaleString('en-US')} built-in · ${summary.mcpInvocations.toLocaleString('en-US')} MCP`}
        />
        <Stat
          label="Failure rate"
          value={formatPercent(failureRatePct)}
          note={`${summary.errorCount.toLocaleString('en-US')} errors · ${summary.deniedCount.toLocaleString('en-US')} denied · ${summary.canceledCount.toLocaleString('en-US')} cancelled`}
          tone={failureRatePct >= 15 ? 'bad' : failureRatePct >= 5 ? 'watch' : 'plain'}
        />
        <Stat
          label="Median duration"
          value={hasRunTimes ? formatLatency(summary.p50DurationMs) : 'Not reported'}
          note={
            hasRunTimes
              ? `Slowest 5%: ${formatLatency(summary.p95DurationMs ?? summary.p50DurationMs)}`
              : 'Turn on IDE client telemetry for durations'
          }
        />
        <Stat
          label="Active MCP servers"
          value={summary.activeMcpServers.toLocaleString('en-US')}
          note={
            toolTokens > 0
              ? `${summary.distinctToolsUsed} tools · ${fmtTable(summary.estimatedToolTokenTaxUsd)} payload cost`
              : `${summary.distinctToolsUsed} distinct tools used`
          }
        />
      </section>

      {coverage.truncated ? (
        <p data-testid="tools-truncated-notice" className="text-small text-muted">
          Showing the most recent 20,000 tool calls in this window. Pick a shorter period or a
          single team for exact totals.
        </p>
      ) : null}

      {/* Daily trend and category mix */}
      <div className="grid grid-cols-1 gap-10 lg:grid-cols-2">
        <ToolDailyTrendPanel
          dailyTrend={data.dailyTrend}
          totalInvocations={summary.totalInvocations}
          errorRatePct={failureRatePct}
          flat
        />
        <ToolCategoryMixCard
          categoryMix={data.categoryMix}
          totalInvocations={summary.totalInvocations}
          mcpSharePct={summary.mcpSharePct}
          activeCategory={categoryFilter}
          onSelectCategory={onCategoryFilterChange}
          flat
        />
      </div>

      {/* Leaderboard and MCP / client overview */}
      <div className="grid grid-cols-1 gap-10 border-t border-line pt-6 lg:grid-cols-2">
        <TopToolsLeaderboardCard tools={data.topTools} flat />
        <McpAndWorkflowHealthCard
          mcpServers={data.mcpServers}
          hookOutcomes={data.hookOutcomes}
          clientFleet={data.clientFleet}
          avgLlmCallsPerAgentTurn={summary.avgLlmCallsPerAgentTurn}
          totalAgentTurns={summary.totalAgentTurns}
          flat
        />
      </div>

      {/* Server-paginated breakdown table */}
      <Section
        title="Tool breakdown"
        action={
          can.canViewFinopsAndToolAudit ? (
            <Link to={{ page: 'costs', view: 'tools' }} className={linkClass}>
              Inspect tool call log
            </Link>
          ) : undefined
        }
        className="border-t border-line pt-6"
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div
            role="tablist"
            aria-label="Breakdown grouping"
            className="inline-flex rounded-lg border border-line bg-well p-0.5 text-small"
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
                  tableView === id
                    ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="relative flex items-center">
              <Search
                className="pointer-events-none absolute left-2.5 size-3.5 text-muted"
                aria-hidden="true"
              />
              <input
                type="search"
                aria-label="Filter tools or MCP servers"
                value={search}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder="Filter tool or server…"
                className="h-10 sm:h-9 w-56 rounded-lg border border-line bg-card pr-2.5 pl-8 text-body text-ink focus:border-plot focus:outline-none"
              />
            </label>

            <select
              aria-label="Filter telemetry source"
              value={sourceFilter}
              onChange={(e) =>
                onSourceFilterChange(e.target.value as 'all' | ToolTelemetrySource)
              }
              className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-body text-ink focus:border-plot focus:outline-none"
            >
              <option value="all">All sources</option>
              <option value="gateway_wire">Gateway tracking</option>
              <option value="client_otlp">IDE client telemetry</option>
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
                className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-body text-ink focus:border-plot focus:outline-none"
              >
                <option value="invocations_desc">Most called</option>
                <option value="spend_desc">Highest attributed spend</option>
                <option value="error_rate_desc">Highest failure rate</option>
                <option value="latency_desc">Slowest runs</option>
                <option value="name_asc">Name (A–Z)</option>
              </select>
            ) : null}
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-line bg-card">
          <div className="overflow-x-auto">
            {tableView === 'tools' ? (
              <table className="w-full border-collapse text-left text-body">
                <thead>
                  <tr>
                    <th scope="col" className="ledger-th">
                      Tool
                    </th>
                    <th scope="col" className="ledger-th">
                      Category / MCP
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Calls
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Failure rate
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Median duration
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Attributed spend
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      People
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {data.topTools.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-body text-muted">
                        No tool calls match the current filter.
                      </td>
                    </tr>
                  ) : (
                    data.topTools.map((row) => (
                      <tr key={row.toolName} className="transition-colors hover:bg-surface-hover">
                        <td className="px-3.5 py-2.5 font-code text-small font-medium text-ink">
                          {row.toolName}
                        </td>
                        <td className="px-3.5 py-2.5 text-small text-mid">
                          <span>{formatToolCategoryLabel(row.category)}</span>
                          {row.mcpServer ? (
                            <span className="ml-2 font-code text-caption text-ink">
                              {row.mcpServer}
                            </span>
                          ) : null}
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular font-semibold text-ink">
                          {row.invocations.toLocaleString('en-US')}{' '}
                          <span className="font-normal text-muted">
                            ({row.sharePct.toFixed(1)}%)
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular">
                          <span
                            className={cn(
                              row.errorRatePct >= 15
                                ? 'font-medium text-status-blocked'
                                : row.errorRatePct >= 5
                                  ? 'font-medium text-status-alert'
                                  : 'text-mid',
                            )}
                          >
                            {formatPercent(row.errorRatePct)}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-mid">
                          {row.p50DurationMs !== null && row.p50DurationMs > 0
                            ? formatLatency(row.p50DurationMs)
                            : 'Not reported'}
                        </td>
                        <td
                          title={formatUsdSubtitle(row.attributedUsd, 4) ?? undefined}
                          className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-ink"
                        >
                          {fmtUnit(row.attributedUsd)}
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-mid">
                          {row.uniqueUsers.toLocaleString('en-US')}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            ) : tableView === 'mcp' ? (
              <table className="w-full border-collapse text-left text-body">
                <thead>
                  <tr>
                    <th scope="col" className="ledger-th">
                      MCP server
                    </th>
                    <th scope="col" className="ledger-th">
                      Top tools
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Calls
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Failure rate
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Result tokens
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Attributed spend
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      People
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {data.mcpServers.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-body text-muted">
                        No MCP server calls recorded in this period.
                      </td>
                    </tr>
                  ) : (
                    data.mcpServers.map((srv) => (
                      <tr key={srv.mcpServer} className="transition-colors hover:bg-surface-hover">
                        <td className="px-3.5 py-2.5 font-code text-small font-semibold text-ink">
                          {srv.mcpServer}
                        </td>
                        <td className="px-3.5 py-2.5 font-code text-caption text-mid">
                          {srv.topTools.join(', ')}
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular font-semibold text-ink">
                          {srv.invocations.toLocaleString('en-US')}{' '}
                          <span className="font-normal text-muted">
                            ({srv.shareOfMcpPct.toFixed(0)}%)
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-mid">
                          {srv.invocations > 0 ? formatPercent(srv.errorRatePct) : 'Not measured'}
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-mid">
                          {formatTokens(srv.resultEstTokens)}
                        </td>
                        <td
                          title={formatUsdSubtitle(srv.attributedUsd, 4) ?? undefined}
                          className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-ink"
                        >
                          {fmtUnit(srv.attributedUsd)}
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-mid">
                          {srv.uniqueUsers.toLocaleString('en-US')}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            ) : (
              <table className="w-full border-collapse text-left text-body">
                <thead>
                  <tr>
                    <th scope="col" className="ledger-th">
                      Scope
                    </th>
                    <th scope="col" className="ledger-th">
                      Top tool
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Calls
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      MCP calls
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Failure rate
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Attributed spend
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      People
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {data.byScope.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-body text-muted">
                        No breakdown rows in this period.
                      </td>
                    </tr>
                  ) : (
                    data.byScope.map((sc) => (
                      <tr key={sc.scopeId} className="transition-colors hover:bg-surface-hover">
                        <td className="px-3.5 py-2.5">
                          <div className="font-medium text-ink">{sc.scopeName}</div>
                          {sc.subtitle ? (
                            <div className="text-small text-muted">{sc.subtitle}</div>
                          ) : null}
                        </td>
                        <td className="px-3.5 py-2.5 font-code text-caption text-mid">
                          {sc.topTool ?? 'None'}
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular font-semibold text-ink">
                          {sc.invocations.toLocaleString('en-US')}
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-mid">
                          {sc.mcpInvocations.toLocaleString('en-US')}
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-mid">
                          {sc.invocations > 0 ? formatPercent(sc.errorRatePct) : 'Not measured'}
                        </td>
                        <td
                          title={formatUsdSubtitle(sc.attributedUsd, 4) ?? undefined}
                          className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-ink"
                        >
                          {fmtUnit(sc.attributedUsd)}
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-mid">
                          {sc.uniqueUsers.toLocaleString('en-US')}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}
          </div>

          {tableView === 'tools' && data.tablePagination.totalTools > pageSize ? (
            <div className="border-t border-line px-4 py-3">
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
        </div>
      </Section>

      {/* Quiet telemetry coverage footer */}
      <p className="border-t border-line pt-4 text-small text-muted">
        Tracking {coverage.gatewayWireEvents.toLocaleString('en-US')} gateway tool events
        {coverage.clientOtlpActive
          ? ` and ${coverage.clientOtlpEvents.toLocaleString('en-US')} IDE client events across ${coverage.clientOtlpUsers.toLocaleString('en-US')} active people.`
          : '. Turn on IDE client telemetry in '}
        {!coverage.clientOtlpActive ? (
          canOpenSettings ? (
            <>
              <Link to={{ page: 'settings', view: 'data' }} className={linkClass}>
                Usage data settings
              </Link>{' '}
              for exact tool durations and agent turn depth.
            </>
          ) : (
            'Usage data settings for exact tool durations and agent turn depth.'
          )
        ) : null}
      </p>
    </div>
  );
}
