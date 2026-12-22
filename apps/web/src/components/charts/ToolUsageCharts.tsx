import { useState } from 'react';
import type {
  ClientFleetRow,
  HookOutcomeRow,
  McpServerUsageRow,
  ToolCategory,
  ToolCategoryMixRow,
  ToolDailyPoint,
  ToolLeaderboardRow,
} from '@agy/shared';
import { cn } from '../../utils/cn';
import {
  formatDisplayCurrency,
  formatLatency,
  formatPercent,
  formatShortDate,
  formatTokens,
  isLocalDisplayCurrencyActive,
} from '../../utils/format';

function formatCurrency(usd: number | null | undefined, decimals?: number): string {
  return formatDisplayCurrency(usd, {
    decimals: isLocalDisplayCurrencyActive() ? undefined : decimals,
  });
}

/** Single-hue Pocket Studio blue ramp mapped deterministically to tool categories. */
const CATEGORY_BAR_FILL: Record<ToolCategory, string> = {
  filesystem: 'bg-blue-5',
  terminal: 'bg-blue-4',
  mcp: 'bg-blue-3',
  code_search: 'bg-blue-2',
  web_browser: 'bg-blue-1',
  subagent: 'bg-blue-4',
  planning: 'bg-blue-2',
  hook: 'bg-well',
  command: 'bg-well',
  other: 'bg-well',
};

const DAILY_SEGMENTS = [
  { key: 'filesystem', label: 'Filesystem', fill: 'bg-blue-5' },
  { key: 'terminal', label: 'Terminal', fill: 'bg-blue-4' },
  { key: 'mcp', label: 'MCP', fill: 'bg-blue-3' },
  { key: 'codeSearch', label: 'Code search', fill: 'bg-blue-2' },
  { key: 'otherCombined', label: 'Web / Subagent / Other', fill: 'bg-blue-1' },
] as const;

export function ToolDailyTrendPanel({
  dailyTrend,
  totalInvocations,
  errorRatePct,
}: {
  dailyTrend: ToolDailyPoint[];
  totalInvocations: number;
  errorRatePct: number;
}) {
  const [mode, setMode] = useState<'invocations' | 'error_rate'>('invocations');
  const maxInv = Math.max(1, ...dailyTrend.map((d) => d.totalInvocations));
  const maxErr = Math.max(5, ...dailyTrend.map((d) => d.errorRatePct));

  return (
    <article
      className="flex flex-col rounded-xl border border-line bg-card p-6 shadow-[0_2px_8px_rgb(2_6_23/0.04)]"
      data-testid="tools-daily-trend-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-[15.5px] leading-6 font-semibold text-ink">
            Daily tool activity
          </h3>
          <p className="mt-0.5 text-[12.5px] text-mid">
            {mode === 'invocations'
              ? 'Coalesced tool executions by category'
              : 'Daily tool error & denial rate across active scopes'}
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="text-right">
            <p className="font-mono-tabular text-[22px] leading-7 font-bold tracking-[-0.02em] text-ink">
              {mode === 'invocations'
                ? totalInvocations.toLocaleString()
                : formatPercent(errorRatePct)}
            </p>
            <p className="text-[11px] text-muted">
              {mode === 'invocations' ? 'total invocations' : 'blended error rate'}
            </p>
          </div>
          <div
            role="group"
            aria-label="Daily tool trend metric"
            className="inline-flex rounded-lg bg-well p-0.5 text-[11.5px]"
          >
            <button
              type="button"
              onClick={() => setMode('invocations')}
              className={cn(
                'rounded-md px-2 py-1 font-medium transition-colors',
                mode === 'invocations' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
              )}
            >
              Volume
            </button>
            <button
              type="button"
              onClick={() => setMode('error_rate')}
              className={cn(
                'rounded-md px-2 py-1 font-medium transition-colors',
                mode === 'error_rate' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
              )}
            >
              Errors %
            </button>
          </div>
        </div>
      </div>

      {dailyTrend.length === 0 ? (
        <div className="mt-6 flex h-[170px] items-center justify-center rounded-lg border border-dashed border-line text-[12.5px] text-muted">
          No tool invocations recorded in this window yet.
        </div>
      ) : (
        <>
          <div className="mt-5 flex h-[170px] items-end gap-1.5">
            {dailyTrend.map((d) => {
              const otherCombined = d.webBrowser + d.subagent + d.planning + d.other;
              if (mode === 'error_rate') {
                const barH = d.errorRatePct > 0 ? Math.max(6, Math.round((d.errorRatePct / maxErr) * 100)) : 2;
                return (
                  <div
                    key={d.date}
                    title={`${d.date}: ${d.errorRatePct.toFixed(1)}% error rate (${d.errorCount}/${d.totalInvocations})`}
                    className="flex h-full flex-1 items-end rounded-[6px] bg-well/65"
                  >
                    <div
                      style={{ height: `${barH}%` }}
                      className={cn(
                        'w-full rounded-[6px] transition-all',
                        d.errorRatePct >= 15
                          ? 'bg-status-blocked'
                          : d.errorRatePct > 0
                            ? 'bg-blue-4'
                            : 'bg-line',
                      )}
                    />
                  </div>
                );
              }

              const totalPct =
                d.totalInvocations > 0
                  ? Math.max(5, Math.round((d.totalInvocations / maxInv) * 100))
                  : 2;
              const segValues: Record<(typeof DAILY_SEGMENTS)[number]['key'], number> = {
                filesystem: d.filesystem,
                terminal: d.terminal,
                mcp: d.mcp,
                codeSearch: d.codeSearch,
                otherCombined,
              };

              return (
                <div
                  key={d.date}
                  title={`${d.date}: ${d.totalInvocations} calls (FS ${d.filesystem}, Term ${d.terminal}, MCP ${d.mcp}, Search ${d.codeSearch}, Other ${otherCombined})`}
                  className="flex h-full flex-1 flex-col justify-end rounded-[6px] bg-well/60"
                >
                  {d.totalInvocations === 0 ? (
                    <div className="h-[3px] w-full rounded-full bg-line" />
                  ) : (
                    <div
                      style={{ height: `${totalPct}%` }}
                      className="flex w-full flex-col-reverse overflow-hidden rounded-[6px]"
                    >
                      {DAILY_SEGMENTS.map((seg) => {
                        const val = segValues[seg.key];
                        if (val <= 0) return null;
                        return (
                          <span
                            key={seg.key}
                            style={{ flexGrow: val }}
                            className={cn('w-full', seg.fill)}
                          />
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="mt-2 flex justify-between font-mono-tabular text-[11px] text-muted">
            <span>{formatShortDate(dailyTrend[0].date)}</span>
            {dailyTrend.length > 2 ? (
              <span>{formatShortDate(dailyTrend[Math.floor(dailyTrend.length / 2)].date)}</span>
            ) : null}
            <span>{formatShortDate(dailyTrend[dailyTrend.length - 1].date)}</span>
          </div>

          {mode === 'invocations' ? (
            <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-[11.5px] text-mid">
              {DAILY_SEGMENTS.map((seg) => (
                <span key={seg.key} className="inline-flex items-center gap-1.5">
                  <span className={cn('size-2 rounded-[2px]', seg.fill)} />
                  {seg.label}
                </span>
              ))}
            </div>
          ) : null}
        </>
      )}
    </article>
  );
}

export function ToolCategoryMixCard({
  categoryMix,
  totalInvocations,
  mcpSharePct,
  onSelectCategory,
  activeCategory,
}: {
  categoryMix: ToolCategoryMixRow[];
  totalInvocations: number;
  mcpSharePct: number;
  activeCategory: 'all' | ToolCategory;
  onSelectCategory: (cat: 'all' | ToolCategory) => void;
}) {
  return (
    <article
      className="flex flex-col rounded-xl border border-line bg-card p-6 shadow-[0_2px_8px_rgb(2_6_23/0.04)]"
      data-testid="tools-category-mix-card"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-[15.5px] leading-6 font-semibold text-ink">
            Tool category &amp; MCP mix
          </h3>
          <p className="mt-0.5 text-[12.5px] text-mid">
            Click a category to filter the leaderboard and breakdown
          </p>
        </div>
        <div className="text-right">
          <p className="font-mono-tabular text-[22px] leading-7 font-bold tracking-[-0.02em] text-ink">
            {formatPercent(mcpSharePct)}
          </p>
          <p className="text-[11px] text-muted">MCP share</p>
        </div>
      </div>

      {categoryMix.length === 0 ? (
        <div className="mt-6 flex h-[170px] items-center justify-center rounded-lg border border-dashed border-line text-[12.5px] text-muted">
          No category distribution yet.
        </div>
      ) : (
        <>
          <div className="mt-5 flex h-6 gap-1">
            {categoryMix.slice(0, 6).map((c) => (
              <span
                key={c.category}
                title={`${c.label}: ${c.invocations.toLocaleString()} (${c.sharePct.toFixed(1)}%)`}
                className={cn(
                  'rounded-md transition-opacity',
                  CATEGORY_BAR_FILL[c.category] ?? 'bg-well',
                  c.category !== 'other' && 'hatch',
                  activeCategory !== 'all' && activeCategory !== c.category && 'opacity-30',
                )}
                style={{ flexGrow: Math.max(1, c.invocations) }}
              />
            ))}
          </div>

          <ul className="mt-4 space-y-1.5 text-[12.5px]">
            {categoryMix.slice(0, 7).map((c) => {
              const isSelected = activeCategory === c.category;
              return (
                <li key={c.category}>
                  <button
                    type="button"
                    onClick={() => onSelectCategory(isSelected ? 'all' : c.category)}
                    className={cn(
                      'flex w-full items-center gap-2.5 rounded-lg px-2 py-1 text-left transition-colors',
                      isSelected ? 'bg-well text-ink' : 'hover:bg-well/60 text-ink',
                    )}
                  >
                    <span
                      className={cn(
                        'size-2.5 shrink-0 rounded-[3px]',
                        CATEGORY_BAR_FILL[c.category] ?? 'bg-well',
                      )}
                    />
                    <span className="font-medium">{c.label}</span>
                    {c.errorCount > 0 ? (
                      <span className="rounded bg-status-blocked-bg px-1.5 py-0.5 font-mono-tabular text-[10.5px] text-status-blocked">
                        {c.errorRatePct.toFixed(0)}% err
                      </span>
                    ) : null}
                    <span className="ml-auto font-mono-tabular text-mid">
                      {c.invocations.toLocaleString()}{' '}
                      <span className="text-muted">({c.sharePct.toFixed(1)}%)</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {totalInvocations > 0 && activeCategory !== 'all' ? (
            <button
              type="button"
              onClick={() => onSelectCategory('all')}
              className="mt-2 self-start text-[11.5px] font-medium text-plot hover:underline"
            >
              Clear category filter
            </button>
          ) : null}
        </>
      )}
    </article>
  );
}

type LeaderboardMetric = 'invocations' | 'spend' | 'error_rate' | 'latency';

export function TopToolsLeaderboardCard({
  tools,
}: {
  tools: ToolLeaderboardRow[];
}) {
  const [metric, setMetric] = useState<LeaderboardMetric>('invocations');

  const ranked = [...tools]
    .sort((a, b) => {
      if (metric === 'spend') return b.attributedUsd - a.attributedUsd;
      if (metric === 'error_rate') return b.errorRatePct - a.errorRatePct || b.invocations - a.invocations;
      if (metric === 'latency') return (b.p95DurationMs ?? -1) - (a.p95DurationMs ?? -1);
      return b.invocations - a.invocations;
    })
    .slice(0, 8);

  const maxVal = Math.max(
    1,
    ...ranked.map((r) =>
      metric === 'spend'
        ? r.attributedUsd
        : metric === 'error_rate'
          ? r.errorRatePct
          : metric === 'latency'
            ? (r.p95DurationMs ?? 0)
            : r.invocations,
    ),
  );

  return (
    <article
      className="flex flex-col rounded-xl border border-line bg-card p-6 shadow-[0_2px_8px_rgb(2_6_23/0.04)]"
      data-testid="tools-leaderboard-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-[15.5px] leading-6 font-semibold text-ink">
            Top tools leaderboard
          </h3>
          <p className="mt-0.5 text-[12.5px] text-mid">
            Ranked by volume, attributed LLM cost, errors, or client p95 runtime
          </p>
        </div>

        <div
          role="group"
          aria-label="Top tools metric"
          className="inline-flex rounded-lg bg-well p-0.5 text-[11.5px]"
        >
          {(
            [
              ['invocations', 'Calls'],
              ['spend', 'Spend'],
              ['error_rate', 'Errors'],
              ['latency', 'p95 ms'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setMetric(id)}
              className={cn(
                'rounded-md px-2 py-1 font-medium transition-colors',
                metric === id ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {ranked.length === 0 ? (
        <div className="mt-6 flex h-[200px] items-center justify-center rounded-lg border border-dashed border-line text-[12.5px] text-muted">
          No tool calls match the current filter.
        </div>
      ) : (
        <div className="mt-4 space-y-2.5">
          {ranked.map((row, idx) => {
            const val =
              metric === 'spend'
                ? row.attributedUsd
                : metric === 'error_rate'
                  ? row.errorRatePct
                  : metric === 'latency'
                    ? (row.p95DurationMs ?? 0)
                    : row.invocations;
            const widthPct = val > 0 ? Math.max(4, Math.round((val / maxVal) * 100)) : 2;
            const formattedVal =
              metric === 'spend'
                ? formatCurrency(row.attributedUsd, 3)
                : metric === 'error_rate'
                  ? formatPercent(row.errorRatePct)
                  : metric === 'latency'
                    ? row.p95DurationMs !== null
                      ? formatLatency(row.p95DurationMs)
                      : 'Wire only'
                    : row.invocations.toLocaleString();

            return (
              <div key={row.toolName} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-[12px]">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-mono-tabular font-medium text-ink">
                      {row.toolName}
                    </span>
                    {row.mcpServer ? (
                      <span className="shrink-0 rounded bg-blue-1/70 px-1.5 py-0.5 font-mono-tabular text-[10px] font-semibold text-blue-5">
                        mcp:{row.mcpServer}
                      </span>
                    ) : null}
                  </div>
                  <span className="shrink-0 font-mono-tabular font-semibold text-ink">
                    {formattedVal}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-well">
                  <div
                    style={{ width: `${widthPct}%` }}
                    className={cn(
                      'h-full rounded-full transition-all',
                      metric === 'error_rate' && row.errorRatePct >= 15
                        ? 'bg-status-blocked'
                        : idx === 0
                          ? 'bg-blue-5'
                          : idx < 3
                            ? 'bg-blue-4'
                            : 'bg-blue-3',
                    )}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </article>
  );
}

export function McpAndWorkflowHealthCard({
  mcpServers,
  hookOutcomes,
  clientFleet,
  avgLlmCallsPerAgentTurn,
  totalAgentTurns,
}: {
  mcpServers: McpServerUsageRow[];
  hookOutcomes: HookOutcomeRow[];
  clientFleet: ClientFleetRow[];
  avgLlmCallsPerAgentTurn: number | null;
  totalAgentTurns: number;
}) {
  return (
    <article
      className="flex flex-col rounded-xl border border-line bg-card p-6 shadow-[0_2px_8px_rgb(2_6_23/0.04)]"
      data-testid="tools-workflow-health-card"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-[15.5px] leading-6 font-semibold text-ink">
            MCP servers, hooks &amp; client fleet
          </h3>
          <p className="mt-0.5 text-[12.5px] text-mid">
            Agent loop depth, MCP payload tax, hook blocks, and client OTLP versions
          </p>
        </div>
        <div className="text-right">
          <p className="font-mono-tabular text-[22px] leading-7 font-bold tracking-[-0.02em] text-ink">
            {avgLlmCallsPerAgentTurn !== null ? `${avgLlmCallsPerAgentTurn.toFixed(1)}×` : '—'}
          </p>
          <p className="text-[11px] text-muted">
            {totalAgentTurns > 0 ? `LLM calls/turn (${totalAgentTurns} turns)` : 'Enable OTLP for turns'}
          </p>
        </div>
      </div>

      <div className="mt-4 space-y-4">
        {/* MCP Server Top List */}
        <div>
          <p className="text-[11px] font-semibold tracking-wider text-muted uppercase">
            Active MCP servers ({mcpServers.length})
          </p>
          {mcpServers.length === 0 ? (
            <p className="mt-1.5 text-[12px] text-muted">
              No MCP server tool calls observed in this period.
            </p>
          ) : (
            <ul className="mt-1.5 space-y-1.5 text-[12px]">
              {mcpServers.slice(0, 4).map((m) => (
                <li
                  key={m.mcpServer}
                  className="flex items-center justify-between gap-2 rounded-lg border border-line bg-paper px-2.5 py-1.5"
                >
                  <div className="min-w-0">
                    <span className="font-mono-tabular font-semibold text-ink">{m.mcpServer}</span>
                    <span className="ml-2 text-[11px] text-muted">
                      {m.toolCount} tools · {m.uniqueUsers} users
                    </span>
                  </div>
                  <div className="shrink-0 font-mono-tabular text-[11.5px] text-mid">
                    <strong className="text-ink">{m.invocations}</strong> calls ·{' '}
                    {formatTokens(m.resultEstTokens)} tok
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Hooks & Client Fleet */}
        <div className="grid grid-cols-1 gap-3 border-t border-line pt-3 sm:grid-cols-2">
          <div>
            <p className="text-[11px] font-semibold tracking-wider text-muted uppercase">
              Lifecycle hooks ({hookOutcomes.length})
            </p>
            {hookOutcomes.length === 0 ? (
              <p className="mt-1 text-[11.5px] text-muted">No hook telemetry reported yet.</p>
            ) : (
              <ul className="mt-1.5 space-y-1 text-[11.5px]">
                {hookOutcomes.slice(0, 4).map((h) => (
                  <li key={h.hookName} className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono-tabular text-ink">{h.hookName}</span>
                    <span className="shrink-0 font-mono-tabular text-mid">
                      {h.invocations}
                      {h.deniedCount > 0 ? (
                        <span className="ml-1 font-semibold text-status-blocked">
                          ({h.deniedCount} denied)
                        </span>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <p className="text-[11px] font-semibold tracking-wider text-muted uppercase">
              Client fleet &amp; OTLP
            </p>
            {clientFleet.length === 0 ? (
              <p className="mt-1 text-[11.5px] text-muted">No active clients recorded.</p>
            ) : (
              <ul className="mt-1.5 space-y-1 text-[11.5px]">
                {clientFleet.slice(0, 4).map((cf) => (
                  <li
                    key={`${cf.clientSurface}-${cf.clientVersion}`}
                    className="flex items-center justify-between gap-2"
                  >
                    <span className="truncate text-ink">
                      <span className="font-medium">{cf.clientSurface}</span>{' '}
                      <span className="font-mono-tabular text-muted">{cf.clientVersion}</span>
                    </span>
                    <span className="shrink-0 font-mono-tabular text-mid">
                      {cf.uniqueUsers}u ·{' '}
                      <span className={cf.otlpEnabled ? 'font-semibold text-positive' : 'text-muted'}>
                        {cf.otlpEnabled ? 'OTLP' : 'Wire'}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}
