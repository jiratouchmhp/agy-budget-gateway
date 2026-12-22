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

/** Single-hue blue ramp mapped deterministically to tool categories (including raw DB aliases). */
const CATEGORY_BAR_FILL: Record<string, string> = {
  filesystem: 'bg-blue-5',
  terminal: 'bg-blue-4',
  shell: 'bg-blue-4',
  mcp: 'bg-blue-3',
  code_search: 'bg-blue-3',
  browser: 'bg-blue-2',
  web_browser: 'bg-blue-2',
  web: 'bg-blue-1',
  subagent: 'bg-blue-4',
  planning: 'bg-blue-2',
  hook: 'bg-previous',
  command: 'bg-previous',
  other: 'bg-previous',
};

const CATEGORY_DISPLAY_LABELS: Record<string, string> = {
  filesystem: 'Files and edits',
  terminal: 'Terminal',
  shell: 'Terminal',
  mcp: 'MCP servers',
  code_search: 'Code search',
  browser: 'Browser',
  web_browser: 'Web and browser',
  web: 'Web search',
  subagent: 'Subagents',
  planning: 'Planning',
  hook: 'Hooks',
  command: 'Commands',
  other: 'Other',
};

export function formatToolCategoryLabel(category: string, fallback?: string): string {
  const key = category.trim().toLowerCase();
  if (CATEGORY_DISPLAY_LABELS[key]) return CATEGORY_DISPLAY_LABELS[key];
  if (fallback && /[A-Z]/.test(fallback)) return fallback;
  return key.replace(/_/g, ' ').replace(/^\w/, (ch) => ch.toUpperCase());
}

const DAILY_SEGMENTS = [
  { key: 'filesystem', label: 'Files', fill: 'bg-blue-5' },
  { key: 'terminal', label: 'Terminal', fill: 'bg-blue-4' },
  { key: 'mcp', label: 'MCP servers', fill: 'bg-blue-3' },
  { key: 'codeSearch', label: 'Code search', fill: 'bg-blue-2' },
  { key: 'otherCombined', label: 'Other', fill: 'bg-blue-1' },
] as const;

export function ToolDailyTrendPanel({
  dailyTrend,
  totalInvocations,
  errorRatePct,
  flat = false,
}: {
  dailyTrend: ToolDailyPoint[];
  totalInvocations: number;
  errorRatePct: number;
  flat?: boolean;
}) {
  const [mode, setMode] = useState<'invocations' | 'error_rate'>('invocations');
  const maxInv = Math.max(1, ...dailyTrend.map((d) => d.totalInvocations));
  const maxErr = Math.max(5, ...dailyTrend.map((d) => d.errorRatePct));

  return (
    <article
      className={cn(
        'flex flex-col',
        flat ? '' : 'rounded-xl border border-line bg-card p-6 shadow-[var(--shadow-ledger)]',
      )}
      data-testid="tools-daily-trend-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-lead font-semibold text-ink">
            Daily tool activity
          </h3>
          <p className="mt-0.5 text-small text-muted">
            {mode === 'invocations'
              ? 'Tool calls per day grouped by category'
              : 'Share of tool calls that failed or were denied each day'}
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="text-right">
            <p className="font-mono-tabular text-title font-semibold text-ink">
              {mode === 'invocations'
                ? totalInvocations.toLocaleString('en-US')
                : formatPercent(errorRatePct)}
            </p>
            <p className="text-caption text-muted">
              {mode === 'invocations' ? 'total calls' : 'failure rate'}
            </p>
          </div>
          <div
            role="group"
            aria-label="Daily tool trend view"
            className="inline-flex rounded-lg border border-line bg-well p-0.5 text-small"
          >
            <button
              type="button"
              onClick={() => setMode('invocations')}
              className={cn(
                'rounded-md px-2.5 py-1 font-medium transition-colors',
                mode === 'invocations'
                  ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                  : 'text-mid hover:text-ink',
              )}
            >
              Calls
            </button>
            <button
              type="button"
              onClick={() => setMode('error_rate')}
              className={cn(
                'rounded-md px-2.5 py-1 font-medium transition-colors',
                mode === 'error_rate'
                  ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                  : 'text-mid hover:text-ink',
              )}
            >
              Failures
            </button>
          </div>
        </div>
      </div>

      {dailyTrend.length === 0 ? (
        <div className="mt-5 py-8 text-small text-muted">
          No tool calls recorded in this period yet.
        </div>
      ) : (
        <>
          <div className="mt-5 flex h-[160px] items-end gap-1.5">
            {dailyTrend.map((d) => {
              const otherCombined = d.webBrowser + d.subagent + d.planning + d.other;
              if (mode === 'error_rate') {
                const barH =
                  d.errorRatePct > 0
                    ? Math.max(6, Math.round((d.errorRatePct / maxErr) * 100))
                    : 2;
                return (
                  <div
                    key={d.date}
                    title={`${d.date}: ${d.errorRatePct.toFixed(1)}% failed (${d.errorCount} of ${d.totalInvocations})`}
                    className="flex h-full flex-1 items-end rounded-[4px] bg-well/65"
                  >
                    <div
                      style={{ height: `${barH}%` }}
                      className={cn(
                        'w-full rounded-[4px] transition-all',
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
                  title={`${d.date}: ${d.totalInvocations.toLocaleString('en-US')} calls`}
                  className="flex h-full flex-1 flex-col justify-end rounded-[4px] bg-well/60"
                >
                  {d.totalInvocations === 0 ? (
                    <div className="h-[3px] w-full rounded-full bg-line" />
                  ) : (
                    <div
                      style={{ height: `${totalPct}%` }}
                      className="flex w-full flex-col-reverse overflow-hidden rounded-[4px]"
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

          <div className="mt-2 flex justify-between font-mono-tabular text-caption text-muted">
            <span>{formatShortDate(dailyTrend[0].date)}</span>
            {dailyTrend.length > 2 ? (
              <span>{formatShortDate(dailyTrend[Math.floor(dailyTrend.length / 2)].date)}</span>
            ) : null}
            <span>{formatShortDate(dailyTrend[dailyTrend.length - 1].date)}</span>
          </div>

          {mode === 'invocations' ? (
            <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-caption text-mid">
              {DAILY_SEGMENTS.map((seg) => (
                <span key={seg.key} className="inline-flex items-center gap-1.5">
                  <span aria-hidden="true" className={cn('size-2 rounded-[2px]', seg.fill)} />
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
  flat = false,
}: {
  categoryMix: ToolCategoryMixRow[];
  totalInvocations: number;
  mcpSharePct: number;
  activeCategory: 'all' | ToolCategory;
  onSelectCategory: (cat: 'all' | ToolCategory) => void;
  flat?: boolean;
}) {
  return (
    <article
      className={cn(
        'flex flex-col',
        flat ? '' : 'rounded-xl border border-line bg-card p-6 shadow-[var(--shadow-ledger)]',
      )}
      data-testid="tools-category-mix-card"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-lead font-semibold text-ink">
            Tool categories
          </h3>
          <p className="mt-0.5 text-small text-muted">
            Select a category to filter the breakdown below.
          </p>
        </div>
        <div className="text-right">
          <p className="font-mono-tabular text-title font-semibold text-ink">
            {formatPercent(mcpSharePct)}
          </p>
          <p className="text-caption text-muted">MCP share</p>
        </div>
      </div>

      {categoryMix.length === 0 ? (
        <div className="mt-5 py-8 text-small text-muted">
          No category data yet.
        </div>
      ) : (
        <>
          <div className="mt-5 flex h-4 gap-1">
            {categoryMix.slice(0, 6).map((c) => (
              <span
                key={c.category}
                title={`${formatToolCategoryLabel(c.category, c.label)}: ${c.invocations.toLocaleString('en-US')} (${c.sharePct.toFixed(1)}%)`}
                className={cn(
                  'rounded-sm transition-opacity',
                  CATEGORY_BAR_FILL[c.category] ?? 'bg-blue-2',
                  activeCategory !== 'all' && activeCategory !== c.category && 'opacity-30',
                )}
                style={{ flexGrow: Math.max(1, c.invocations) }}
              />
            ))}
          </div>

          <ul className="mt-4 divide-y divide-line text-body">
            {categoryMix.slice(0, 7).map((c) => {
              const isSelected = activeCategory === c.category;
              return (
                <li key={c.category}>
                  <button
                    type="button"
                    onClick={() => onSelectCategory(isSelected ? 'all' : c.category)}
                    aria-pressed={isSelected}
                    className={cn(
                      'flex w-full items-center gap-2.5 px-1.5 py-2 text-left transition-colors',
                      isSelected ? 'bg-well text-ink font-medium' : 'text-ink hover:bg-surface-hover',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'size-2.5 shrink-0 rounded-[2px]',
                        CATEGORY_BAR_FILL[c.category] ?? 'bg-blue-2',
                      )}
                    />
                    <span className="font-medium">{formatToolCategoryLabel(c.category, c.label)}</span>
                    {c.errorCount > 0 ? (
                      <span className="font-mono-tabular text-caption text-status-blocked">
                        {c.errorRatePct.toFixed(0)}% failed
                      </span>
                    ) : null}
                    <span className="ml-auto font-mono-tabular text-mid">
                      {c.invocations.toLocaleString('en-US')}{' '}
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
              className="mt-2 self-start text-small font-medium text-plot hover:underline"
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
  flat = false,
}: {
  tools: ToolLeaderboardRow[];
  flat?: boolean;
}) {
  const [metric, setMetric] = useState<LeaderboardMetric>('invocations');

  const ranked = [...tools]
    .sort((a, b) => {
      if (metric === 'spend') return b.attributedUsd - a.attributedUsd;
      if (metric === 'error_rate')
        return b.errorRatePct - a.errorRatePct || b.invocations - a.invocations;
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
      className={cn(
        'flex flex-col',
        flat ? '' : 'rounded-xl border border-line bg-card p-6 shadow-[var(--shadow-ledger)]',
      )}
      data-testid="tools-leaderboard-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-lead font-semibold text-ink">
            Most-used tools
          </h3>
          <p className="mt-0.5 text-small text-muted">
            Ranked by call volume, attributed spend, failure rate, or slowest runs.
          </p>
        </div>

        <div
          role="group"
          aria-label="Rank tools by"
          className="inline-flex rounded-lg border border-line bg-well p-0.5 text-small"
        >
          {(
            [
              ['invocations', 'Calls'],
              ['spend', 'Spend'],
              ['error_rate', 'Failures'],
              ['latency', 'Slowest'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setMetric(id)}
              className={cn(
                'rounded-md px-2.5 py-1 font-medium transition-colors',
                metric === id
                  ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                  : 'text-mid hover:text-ink',
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {ranked.length === 0 ? (
        <div className="mt-5 py-8 text-small text-muted">
          No tool calls match the current filter.
        </div>
      ) : (
        <div className="mt-4 space-y-3">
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
                ? formatCurrency(row.attributedUsd, 2)
                : metric === 'error_rate'
                  ? formatPercent(row.errorRatePct)
                  : metric === 'latency'
                    ? row.p95DurationMs !== null && row.p95DurationMs > 0
                      ? formatLatency(row.p95DurationMs)
                      : 'Not reported'
                    : row.invocations.toLocaleString('en-US');

            return (
              <div key={row.toolName} className="space-y-1">
                <div className="flex flex-wrap items-baseline justify-between gap-2 text-body">
                  <div className="flex min-w-0 flex-wrap items-baseline gap-2">
                    <span className="font-code text-small font-medium text-ink">
                      {row.toolName}
                    </span>
                    {row.mcpServer ? (
                      <span className="text-caption text-mid">
                        MCP: {row.mcpServer}
                      </span>
                    ) : null}
                  </div>
                  <span className="shrink-0 font-mono-tabular text-small font-semibold text-ink">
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
  flat = false,
}: {
  mcpServers: McpServerUsageRow[];
  hookOutcomes: HookOutcomeRow[];
  clientFleet: ClientFleetRow[];
  avgLlmCallsPerAgentTurn: number | null;
  totalAgentTurns: number;
  flat?: boolean;
}) {
  return (
    <article
      className={cn(
        'flex flex-col',
        flat ? '' : 'rounded-xl border border-line bg-card p-6 shadow-[var(--shadow-ledger)]',
      )}
      data-testid="tools-workflow-health-card"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-lead font-semibold text-ink">
            MCP servers, hooks, and clients
          </h3>
          <p className="mt-0.5 text-small text-muted">
            External integrations, hook decisions, and active editor versions.
          </p>
        </div>
        <div className="text-right">
          <p className="font-mono-tabular text-title font-semibold text-ink">
            {avgLlmCallsPerAgentTurn !== null ? `${avgLlmCallsPerAgentTurn.toFixed(1)}×` : 'Not measured'}
          </p>
          <p className="text-caption text-muted">
            {totalAgentTurns > 0
              ? `Model calls per turn (${totalAgentTurns.toLocaleString('en-US')} turns)`
              : 'Needs IDE client telemetry'}
          </p>
        </div>
      </div>

      <div className="mt-4 space-y-4">
        {/* MCP Server Top List */}
        <div>
          <p className="text-small font-medium text-mid">
            Active MCP servers ({mcpServers.length})
          </p>
          {mcpServers.length === 0 ? (
            <p className="mt-1.5 text-small text-muted">
              No MCP server tool calls recorded in this period.
            </p>
          ) : (
            <ul className="mt-1.5 divide-y divide-line text-body">
              {mcpServers.slice(0, 5).map((m) => (
                <li
                  key={m.mcpServer}
                  className="flex flex-wrap items-baseline justify-between gap-2 py-2"
                >
                  <div className="min-w-0">
                    <span className="font-code text-small font-medium text-ink">{m.mcpServer}</span>
                    <span className="ml-2 text-small text-muted">
                      {m.toolCount} {m.toolCount === 1 ? 'tool' : 'tools'} · {m.uniqueUsers}{' '}
                      {m.uniqueUsers === 1 ? 'person' : 'people'}
                    </span>
                  </div>
                  <div className="shrink-0 font-mono-tabular text-small text-mid">
                    <strong className="font-semibold text-ink">
                      {m.invocations.toLocaleString('en-US')}
                    </strong>{' '}
                    calls · {formatTokens(m.resultEstTokens)} tokens
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Hooks & Client Fleet */}
        <div className="grid grid-cols-1 gap-4 border-t border-line pt-3.5 sm:grid-cols-2">
          <div>
            <p className="text-small font-medium text-mid">
              Lifecycle hooks ({hookOutcomes.length})
            </p>
            {hookOutcomes.length === 0 ? (
              <p className="mt-1 text-small text-muted">No hook events reported yet.</p>
            ) : (
              <ul className="mt-1.5 space-y-1.5 text-small">
                {hookOutcomes.slice(0, 4).map((h) => (
                  <li key={h.hookName} className="flex items-baseline justify-between gap-2">
                    <span className="font-code text-caption text-ink">{h.hookName}</span>
                    <span className="shrink-0 font-mono-tabular text-mid">
                      {h.invocations.toLocaleString('en-US')}
                      {h.deniedCount > 0 ? (
                        <span className="ml-1 font-medium text-status-blocked">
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
            <p className="text-small font-medium text-mid">
              Connected clients
            </p>
            {clientFleet.length === 0 ? (
              <p className="mt-1 text-small text-muted">No active clients recorded.</p>
            ) : (
              <ul className="mt-1.5 space-y-1.5 text-small">
                {clientFleet.slice(0, 4).map((cf) => {
                  const showVersion =
                    cf.clientVersion &&
                    cf.clientVersion !== 'gateway-wire-only' &&
                    cf.clientVersion !== 'unknown';
                  return (
                    <li
                      key={`${cf.clientSurface}-${cf.clientVersion}`}
                      className="flex items-baseline justify-between gap-2"
                    >
                      <span className="text-ink">
                        <span className="font-medium">{cf.clientSurface}</span>
                        {showVersion ? (
                          <span className="ml-1.5 font-mono-tabular text-caption text-muted">
                            {cf.clientVersion}
                          </span>
                        ) : null}
                      </span>
                      <span className="shrink-0 font-mono-tabular text-mid">
                        {cf.uniqueUsers.toLocaleString('en-US')}{' '}
                        {cf.uniqueUsers === 1 ? 'person' : 'people'} ·{' '}
                        <span className={cf.otlpEnabled ? 'font-medium text-positive' : 'text-muted'}>
                          {cf.otlpEnabled ? 'IDE telemetry' : 'Gateway only'}
                        </span>
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}
