import { useMemo } from 'react';
import type { DeepDiveSessionRow, DeepDiveSessionsResponse } from '@agy/shared';
import {
  AlertTriangle,
  DollarSign,
  Flame,
  Layers,
  MessageSquare,
  RotateCw,
  Wrench,
} from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatDateTime, formatLatency, formatRelativeTime } from '../../utils/format';
import { inferVendorFromModel } from '../icons/BrandIcons';
import { PaginationBar } from '../PaginationBar';
import { Card } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { CountUp } from '../ui/CountUp';
import { EmptyArt } from '../ui/EmptyArt';
import { Face, VendorMark } from '../ui/Face';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import {
  QuadrantScatterChart,
  formatCount,
  formatMoney,
  type QuadrantScatterPoint,
  type QuadrantTone,
} from '../viz';
import {
  formatShare,
  formatTokenCount,
  formatWorkflowLabel,
  resolveModelDisplayName,
} from './costsUtils';
import { FilterSelect, SearchBox } from './parts';

export type SessionSortBy =
  | 'totalUsd'
  | 'turnsCount'
  | 'totalTokens'
  | 'toolCallCount'
  | 'errorCount'
  | 'cacheHitRatePct'
  | 'lastEventAt';

const SESSION_SORT_OPTIONS: ReadonlyArray<{ value: SessionSortBy; label: string }> = [
  { value: 'totalUsd', label: 'Highest spend' },
  { value: 'turnsCount', label: 'Most turns' },
  { value: 'totalTokens', label: 'Most tokens' },
  { value: 'toolCallCount', label: 'Most tool calls' },
  { value: 'errorCount', label: 'Most retries / errors' },
  { value: 'cacheHitRatePct', label: 'Highest cache hit' },
  { value: 'lastEventAt', label: 'Most recent' },
];

function shortConversationId(id: string): string {
  if (id.length <= 16) return id;
  return `${id.slice(0, 8)}…${id.slice(-6)}`;
}

function estimateContextTokens(row: DeepDiveSessionRow): number {
  if (row.turnsCount <= 1) return row.inputTokens;
  return Math.round(row.inputTokens / row.turnsCount);
}

function isLongContextSession(row: DeepDiveSessionRow): boolean {
  return estimateContextTokens(row) > 100_000 || row.inputTokens > 200_000;
}

function computePercentile(values: readonly number[], pct: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return sorted[idx];
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function quadrantTone(
  turns: number,
  costUsd: number,
  xThreshold: number,
  yThreshold: number,
): QuadrantTone {
  const highTurns = turns >= xThreshold;
  const highCost = costUsd >= yThreshold;
  if (highTurns && highCost) return 'bad';
  if (!highTurns && highCost) return 'hot';
  if (highTurns && !highCost) return 'good';
  return 'cobalt';
}

interface DeepDiveSessionsSectionProps {
  /** Top sessions by spend for the scatter plot & KPI strip. */
  scatterData: DeepDiveSessionsResponse | null;
  scatterLoading: boolean;
  scatterError: string | null;
  onRetryScatter: () => void;
  /** Server-paginated & searchable ledger rows. */
  tableData: DeepDiveSessionsResponse | null;
  tableLoading: boolean;
  tableError: string | null;
  onRetryTable: () => void;
  search: string;
  onSearch: (next: string) => void;
  sortBy: SessionSortBy;
  onSortBy: (next: SessionSortBy) => void;
  page: number;
  pageSize: number;
  onPageChange: (next: number) => void;
  onPageSizeChange: (next: number) => void;
  modelNames: ReadonlyMap<string, string>;
  longContextRequestsCount?: number;
  selectedTraceId: string | null;
  onOpenTrace: (traceId: string) => void;
  onFilterRepo: (repoSlug: string) => void;
}

export function DeepDiveSessionsSection({
  scatterData,
  scatterLoading,
  scatterError,
  onRetryScatter,
  tableData,
  tableLoading,
  tableError,
  onRetryTable,
  search,
  onSearch,
  sortBy,
  onSortBy,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  modelNames,
  longContextRequestsCount,
  selectedTraceId,
  onOpenTrace,
  onFilterRepo,
}: DeepDiveSessionsSectionProps) {
  const scatterRows = scatterData?.items ?? [];
  const summary = scatterData?.summary ?? tableData?.summary;

  const { points, xThreshold, yThreshold, overFiveCount, overFiveUsd, longContextSessionsCount, p95CostUsd, medianCostUsd } =
    useMemo(() => {
      const turnsList = scatterRows.map((r) => r.turnsCount);
      const costList = scatterRows.map((r) => r.totalUsd);
      const xThr = Math.max(2, Math.round(medianOf(turnsList) || 4));
      const yThr = Math.max(0.05, Number((medianOf(costList) || 1).toFixed(4)));

      let over5 = 0;
      let over5Sum = 0;
      let longCtx = 0;
      for (const r of scatterRows) {
        if (r.totalUsd > 5) {
          over5 += 1;
          over5Sum += r.totalUsd;
        }
        if (isLongContextSession(r)) longCtx += 1;
      }

      const scatterPts: QuadrantScatterPoint[] = scatterRows.map((row) => {
        const modelLabel = resolveModelDisplayName(row.primaryModel, modelNames);
        const contextEst = estimateContextTokens(row);
        return {
          id: row.conversationId,
          label: `${row.displayName || row.userEmail} · ${shortConversationId(row.conversationId)}`,
          x: row.turnsCount,
          y: row.totalUsd,
          size: row.totalTokens,
          tone: quadrantTone(row.turnsCount, row.totalUsd, xThr, yThr),
          meta: [
            { label: 'Model', value: modelLabel },
            { label: 'Avg input / turn', value: formatTokenCount(contextEst) },
            { label: 'Cache hit', value: formatShare(row.cacheHitRatePct) },
            ...(row.toolCallCount > 0 ? [{ label: 'Tool calls', value: formatCount(row.toolCallCount) }] : []),
            ...(row.repoSlug ? [{ label: 'Repository', value: row.repoSlug }] : []),
            ...(row.errorCount > 0 ? [{ label: 'Errors / retries', value: formatCount(row.errorCount) }] : []),
          ],
        };
      });

      const resolvedP95 =
        summary?.p95CostPerSessionUsd !== undefined && summary?.p95CostPerSessionUsd !== null
          ? summary.p95CostPerSessionUsd
          : computePercentile(costList, 95);
      const resolvedMedian =
        summary?.medianCostPerSessionUsd !== undefined && summary?.medianCostPerSessionUsd !== null
          ? summary.medianCostPerSessionUsd
          : computePercentile(costList, 50);

      return {
        points: scatterPts,
        xThreshold: xThr,
        yThreshold: yThr,
        overFiveCount: over5,
        overFiveUsd: over5Sum,
        longContextSessionsCount: longCtx,
        p95CostUsd: resolvedP95 ?? 0,
        medianCostUsd: resolvedMedian,
      };
    }, [scatterRows, modelNames, summary]);

  const selectedConversationId = useMemo(() => {
    if (!selectedTraceId) return null;
    return scatterRows.find((r) => r.sampleTraceId === selectedTraceId)?.conversationId ?? null;
  }, [selectedTraceId, scatterRows]);

  const handleSelectPoint = (conversationId: string) => {
    const match = scatterRows.find((r) => r.conversationId === conversationId);
    if (match?.sampleTraceId) {
      onOpenTrace(match.sampleTraceId);
    } else if (match) {
      onSearch(match.conversationId);
    }
  };

  const tableRows = tableData?.items ?? [];
  const totalSessions = tableData?.total ?? 0;
  const totalPages = Math.max(1, tableData?.totalPages ?? 1);

  return (
    <>
      <Card
        span={12}
        wide
        flush
        icon={MessageSquare}
        title="Sessions & conversations explorer"
        finding={
          summary && summary.totalSessions > 0
            ? `**${formatCount(summary.totalSessions)} sessions** averaging **${formatMoney(summary.avgCostPerSessionUsd)}** across **${summary.avgTurnsPerSession.toFixed(1)} turns** each.`
            : null
        }
        info="Each bubble is a multi-turn conversation (top 50 by spend). Horizontal axis shows turns; vertical axis shows total spend; bubble size reflects total tokens. Click a bubble or row to inspect the trace timeline."
        testId="costs-deep-dive-sessions-scatter-card"
      >
        {/* Summary KPI Strip */}
        <div
          className="grid grid-cols-2 divide-x divide-y divide-line border-t border-b border-line lg:grid-cols-4 lg:divide-y-0"
          data-testid="costs-deep-dive-sessions-kpis"
        >
          <div className="px-4 py-3.5">
            <div className="flex items-center gap-2 text-small text-mid">
              <IconTile icon={DollarSign} tone="blue" size="sm" />
              <span>Avg cost / session</span>
            </div>
            <p className="mt-1.5 font-mono-tabular text-title font-semibold text-secondary-ink">
              {summary ? <CountUp value={summary.avgCostPerSessionUsd} format={formatMoney} /> : '—'}
            </p>
            <p className="mt-0.5 text-caption text-muted">
              {summary
                ? `${formatCount(summary.totalSessions)} sessions · ${summary.avgTurnsPerSession.toFixed(1)} avg turns`
                : 'Loading…'}
            </p>
          </div>
          <div className="px-4 py-3.5">
            <div className="flex items-center gap-2 text-small text-mid">
              <IconTile icon={Flame} tone="warn" size="sm" />
              <span>Top 5% cost / session</span>
            </div>
            <p className="mt-1.5 font-mono-tabular text-title font-semibold text-secondary-ink">
              {summary ? <CountUp value={p95CostUsd} format={formatMoney} /> : '—'}
            </p>
            <p className="mt-0.5 text-caption text-muted">
              {medianCostUsd !== null ? `Median ${formatMoney(medianCostUsd)}` : 'Top 5% spend threshold'}
            </p>
          </div>
          <div className="px-4 py-3.5">
            <div className="flex items-center gap-2 text-small text-mid">
              <IconTile icon={AlertTriangle} tone={overFiveCount > 0 ? 'hot' : 'plain'} size="sm" />
              <span>Sessions &gt;{formatMoney(5)}</span>
            </div>
            <p className="mt-1.5 font-mono-tabular text-title font-semibold text-secondary-ink">
              {scatterData ? <CountUp value={overFiveCount} format={formatCount} /> : '—'}
            </p>
            <p className="mt-0.5 text-caption text-muted">
              {overFiveCount > 0
                ? `${formatMoney(overFiveUsd)} combined spend`
                : `No sessions above ${formatMoney(5)}`}
            </p>
          </div>
          <div className="px-4 py-3.5">
            <div className="flex items-center gap-2 text-small text-mid">
              <IconTile icon={Layers} tone={longContextSessionsCount > 0 ? 'warn' : 'plain'} size="sm" />
              <span>Long-context sessions</span>
            </div>
            <p className="mt-1.5 font-mono-tabular text-title font-semibold text-secondary-ink">
              {scatterData ? <CountUp value={longContextSessionsCount} format={formatCount} /> : '—'}
            </p>
            <p className="mt-0.5 text-caption text-muted">
              {longContextRequestsCount !== undefined && longContextRequestsCount > 0
                ? `${formatCount(longContextRequestsCount)} requests >100k tokens`
                : 'Sessions averaging >100k input / turn'}
            </p>
          </div>
        </div>

        <div className="px-[18px] py-4">
          {scatterError ? (
            <LoadError what="Session efficiency scatter" detail={scatterError} onRetry={onRetryScatter} />
          ) : scatterLoading && !scatterData ? (
            <Skeleton className="h-[320px] w-full" />
          ) : points.length === 0 ? (
            <EmptyArt
              size="sm"
              title="No multi-turn conversations in this period"
              detail="Conversations appear here once agents send requests with a conversation or session ID."
            />
          ) : (
            <QuadrantScatterChart
              label="Session turns versus total spend"
              testId="costs-deep-dive-sessions-quadrant"
              height={320}
              points={points}
              xLabel="Turns"
              yLabel="Session cost"
              xFormat={formatCount}
              yFormat={formatMoney}
              sizeLabel="Total tokens"
              sizeFormat={formatTokenCount}
              xThreshold={xThreshold}
              yThreshold={yThreshold}
              quadrantLabels={[
                'High-cost single-turn',
                'High-cost multi-turn',
                'Low-cost quick',
                'Efficient multi-turn',
              ]}
              onSelect={handleSelectPoint}
              selectedId={selectedConversationId}
            />
          )}
        </div>
      </Card>

      {/* Server-paginated Conversations Table */}
      <Card
        span={12}
        flush
        label="Conversations ledger"
        testId="costs-deep-dive-sessions-table-card"
        className={cn('transition-opacity duration-200', tableLoading && tableRows.length > 0 && 'opacity-70')}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 px-[18px] py-3.5">
          <div className="flex w-full flex-wrap items-center gap-2 lg:w-auto">
            <SearchBox
              testId="costs-deep-dive-sessions-search"
              label="Search conversations by ID, user email, repository, project, or model"
              placeholder="Search conversations…"
              value={search}
              onChange={onSearch}
            />
            <FilterSelect
              testId="costs-deep-dive-sessions-sort"
              label="Sort conversations"
              value={sortBy}
              options={SESSION_SORT_OPTIONS}
              onChange={(v) => onSortBy(v as SessionSortBy)}
            />
          </div>
          <p className="font-mono-tabular text-small text-mid">
            <b className="font-semibold text-ink">{formatCount(totalSessions)}</b>{' '}
            {totalSessions === 1 ? 'conversation' : 'conversations'}
          </p>
        </div>

        {tableError ? (
          <div className="px-[18px] pb-4">
            <LoadError what="Conversations" detail={tableError} onRetry={onRetryTable} />
          </div>
        ) : tableLoading && tableRows.length === 0 ? (
          <div className="px-[18px] pb-[18px]" aria-busy="true">
            <Skeleton className="h-72 w-full" />
          </div>
        ) : tableRows.length === 0 ? (
          <EmptyArt
            size="sm"
            scene={search ? 'search' : 'list'}
            title={search ? 'No conversations match your search' : 'No conversations recorded yet'}
            action={
              search ? (
                <button type="button" onClick={() => onSearch('')} className="ledger-btn-secondary">
                  Clear search
                </button>
              ) : undefined
            }
          />
        ) : (
          <Table
            bare
            label="Agent conversations"
            minWidth={1080}
            className="[&_td]:px-2.5! [&_th]:px-2.5!"
            footer={
              totalSessions > pageSize || page > 1 ? (
                <PaginationBar
                  page={page}
                  pageSize={pageSize}
                  total={totalSessions}
                  totalPages={totalPages}
                  itemLabel="conversations"
                  onPageChange={onPageChange}
                  onPageSizeChange={onPageSizeChange}
                />
              ) : undefined
            }
          >
            <thead>
              <tr>
                <Th>Conversation</Th>
                <Th>User</Th>
                <Th>Repository and workflow</Th>
                <Th align="right" sorted={sortBy === 'turnsCount' ? 'desc' : null} onSort={() => onSortBy('turnsCount')}>
                  Turns
                </Th>
                <Th align="right" sorted={sortBy === 'totalUsd' ? 'desc' : null} onSort={() => onSortBy('totalUsd')}>
                  Total spend
                </Th>
                <Th align="right" sorted={sortBy === 'totalTokens' ? 'desc' : null} onSort={() => onSortBy('totalTokens')}>
                  Context tokens
                </Th>
                <Th align="right" sorted={sortBy === 'cacheHitRatePct' ? 'desc' : null} onSort={() => onSortBy('cacheHitRatePct')}>
                  Cache hit rate
                </Th>
                <Th>Top model</Th>
                <Th align="right" sorted={sortBy === 'toolCallCount' ? 'desc' : null} onSort={() => onSortBy('toolCallCount')}>
                  Tools / retries
                </Th>
                <Th align="right">Trace</Th>
              </tr>
            </thead>
            <tbody>
              {tableRows.map((row) => {
                const topModel = resolveModelDisplayName(row.primaryModel, modelNames);
                const contextEst = estimateContextTokens(row);
                const longCtx = isLongContextSession(row);
                const retries = row.errorCount + row.blockedCount + row.downgradedCount;
                const open = () => {
                  if (row.sampleTraceId) onOpenTrace(row.sampleTraceId);
                };
                return (
                  <tr
                    key={row.conversationId}
                    data-testid={`deep-dive-session-row-${row.conversationId}`}
                    onClick={row.sampleTraceId ? open : undefined}
                    className={row.sampleTraceId ? 'cursor-pointer' : undefined}
                  >
                    <td>
                      <p className="font-code font-medium text-ink" title={row.conversationId}>
                        {shortConversationId(row.conversationId)}
                      </p>
                      <p className="text-caption text-muted" title={formatDateTime(row.lastEventAt)}>
                        {formatRelativeTime(row.lastEventAt)}
                        {row.p95LatencyMs ? ` · slowest 5% ${formatLatency(row.p95LatencyMs)}` : ''}
                      </p>
                    </td>
                    <td>
                      <div className="flex items-center gap-2">
                        <Face name={row.displayName || row.userEmail} />
                        <div className="min-w-0">
                          <p className="max-w-[140px] truncate font-medium text-ink" title={row.userEmail}>
                            {row.displayName || row.userEmail}
                          </p>
                          <p className="max-w-[140px] truncate text-caption text-muted" title={`${row.teamName} · ${row.buName}`}>
                            {row.teamName}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td>
                      <div className="min-w-0 space-y-1">
                        {row.repoSlug ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onFilterRepo(row.repoSlug!);
                            }}
                            title={`Filter diagnostics by ${row.repoSlug}`}
                            className="block max-w-[160px] truncate font-code text-small font-medium text-plot hover:underline"
                          >
                            {row.repoSlug}
                          </button>
                        ) : row.projectTag ? (
                          <span className="block max-w-[160px] truncate font-code text-small text-ink">
                            {row.projectTag}
                          </span>
                        ) : (
                          <span className="text-caption text-muted">Unattributed</span>
                        )}
                        {row.workflowType ? (
                          <Chip tone="plain">{formatWorkflowLabel(row.workflowType)}</Chip>
                        ) : null}
                      </div>
                    </td>
                    <td className="text-right font-mono-tabular whitespace-nowrap text-ink">
                      {formatCount(row.turnsCount)}
                    </td>
                    <td className="text-right font-mono-tabular whitespace-nowrap">
                      <span className={cn('font-semibold', row.totalUsd > 5 ? 'text-hot' : 'text-secondary-ink')}>
                        {formatMoney(row.totalUsd)}
                      </span>
                      {row.cacheSavingsUsd > 0 ? (
                        <span className="block text-caption text-good">
                          {formatMoney(row.cacheSavingsUsd)} saved
                        </span>
                      ) : null}
                    </td>
                    <td className="text-right font-mono-tabular whitespace-nowrap">
                      <span className={cn('font-medium', longCtx ? 'text-warn' : 'text-ink')}>
                        {formatTokenCount(contextEst)}
                      </span>
                      <span className="block text-caption text-muted">
                        {formatTokenCount(row.totalTokens)} total
                      </span>
                    </td>
                    <td className="text-right font-mono-tabular whitespace-nowrap text-mid">
                      {row.inputTokens > 0 ? formatShare(row.cacheHitRatePct) : '—'}
                    </td>
                    <td>
                      <div className="flex items-center gap-2">
                        <VendorMark provider={inferVendorFromModel(row.primaryModel)} size={22} />
                        <div className="min-w-0">
                          <p className="max-w-[140px] truncate text-ink" title={topModel}>
                            {topModel}
                          </p>
                          {row.modelsUsed.length > 1 ? (
                            <p className="text-caption text-muted">
                              +{row.modelsUsed.length - 1} other {row.modelsUsed.length === 2 ? 'model' : 'models'}
                            </p>
                          ) : null}
                        </div>
                      </div>
                    </td>
                    <td className="text-right font-mono-tabular whitespace-nowrap">
                      <div className="inline-flex flex-col items-end gap-1">
                        <span className="inline-flex items-center gap-1 text-ink">
                          <Wrench className="size-3 text-muted" aria-hidden="true" />
                          {formatCount(row.toolCallCount)}
                        </span>
                        {retries > 0 ? (
                          <Chip tone={row.errorCount > 0 || row.blockedCount > 0 ? 'bad' : 'warn'} icon={RotateCw}>
                            {row.errorCount > 0 && row.blockedCount + row.downgradedCount === 0
                              ? `${formatCount(row.errorCount)} ${row.errorCount === 1 ? 'error' : 'errors'}`
                              : row.errorCount === 0 && row.blockedCount === 0
                                ? `${formatCount(row.downgradedCount)} ${row.downgradedCount === 1 ? 'downgrade' : 'downgrades'}`
                                : `${formatCount(retries)} ${retries === 1 ? 'issue' : 'issues'}`}
                          </Chip>
                        ) : null}
                      </div>
                    </td>
                    <td className="text-right whitespace-nowrap">
                      {row.sampleTraceId ? (
                        <button
                          type="button"
                          data-testid={`deep-dive-trace-${row.conversationId}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            open();
                          }}
                          className="ledger-btn-secondary ledger-btn-sm"
                        >
                          View trace
                        </button>
                      ) : (
                        <span className="text-caption text-muted">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>
    </>
  );
}
