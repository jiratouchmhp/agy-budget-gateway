import { useMemo, useState } from 'react';
import { formatToolCategoryLabel, type ToolCategory, type ToolTelemetrySource } from '@agy/shared';
import { ArrowRight, Table2 } from 'lucide-react';
import type { ExtendedToolUsageAnalyticsResponse } from '../../api/client';
import { Link } from '../../router';
import type { RouteParams } from '../../routes';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatLatency, formatPercent, formatTokens, formatUsdSubtitle } from '../../utils/format';
import { SearchField } from '../finops/SearchField';
import { PaginationBar } from '../PaginationBar';
import { Card } from '../ui/Card';
import { Segmented } from '../ui/KpiTabs';
import { linkClass } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { formatMoney } from '../viz';
import type { ToolSort } from './ToolsView';
import { toolColor } from './toolKinds';

type By = 'tools' | 'mcp' | 'scope';

export type McpTableSort =
  | 'invocations_desc'
  | 'error_rate_desc'
  | 'latency_desc'
  | 'tokens_desc'
  | 'spend_desc'
  | 'name_asc';

export type ScopeToolSort =
  | 'invocations_desc'
  | 'mcp_desc'
  | 'error_rate_desc'
  | 'spend_desc'
  | 'users_desc'
  | 'name_asc';

const num = (n: number) => n.toLocaleString('en-US');
const right = 'text-right whitespace-nowrap font-mono-tabular';

function Rate({ pct, calls }: { pct: number; calls: number }) {
  if (calls === 0) return <span className="text-muted">Not measured</span>;
  return <span className={cn(pct >= 15 ? 'font-medium text-bad' : pct >= 7.5 ? 'font-medium text-hot' : 'text-mid')}>{formatPercent(pct)}</span>;
}

/** Every tool, server and unit with its figures. Tools are server-paged; MCP servers and scopes support sorting and pagination. */
export function ToolTableCard({
  data,
  category,
  source,
  search,
  onFilter,
  sort,
  onSort,
  page,
  pageSize,
  onPage,
  onPageSize,
}: {
  data: ExtendedToolUsageAnalyticsResponse;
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
  const { can } = useSession();
  const [by, setBy] = useState<By>('tools');
  const [mcpSort, setMcpSort] = useState<McpTableSort>('invocations_desc');
  const [scopeSort, setScopeSort] = useState<ScopeToolSort>('invocations_desc');
  const [subPaging, setSubPaging] = useState({ key: '', page: 1, pageSize: 15 });

  const qLower = search.trim().toLowerCase();

  const sortedMcp = useMemo(() => {
    const list = data.mcpServers.filter((m) => {
      if (!qLower) return true;
      return (
        m.mcpServer.toLowerCase().includes(qLower) ||
        m.topTools.some((t) => t.toLowerCase().includes(qLower))
      );
    });
    return [...list].sort((a, b) => {
      switch (mcpSort) {
        case 'error_rate_desc':
          return b.errorRatePct - a.errorRatePct || b.invocations - a.invocations;
        case 'latency_desc':
          return (b.p95DurationMs ?? -1) - (a.p95DurationMs ?? -1) || b.invocations - a.invocations;
        case 'tokens_desc':
          return b.resultEstTokens - a.resultEstTokens || b.invocations - a.invocations;
        case 'spend_desc':
          return b.attributedUsd - a.attributedUsd || b.invocations - a.invocations;
        case 'name_asc':
          return a.mcpServer.localeCompare(b.mcpServer);
        case 'invocations_desc':
        default:
          return b.invocations - a.invocations || b.attributedUsd - a.attributedUsd;
      }
    });
  }, [data.mcpServers, qLower, mcpSort]);

  const sortedScope = useMemo(() => {
    const list = data.byScope.filter((s) => {
      if (!qLower) return true;
      return (
        s.scopeName.toLowerCase().includes(qLower) ||
        (s.subtitle?.toLowerCase().includes(qLower) ?? false) ||
        (s.topTool?.toLowerCase().includes(qLower) ?? false)
      );
    });
    return [...list].sort((a, b) => {
      switch (scopeSort) {
        case 'mcp_desc':
          return b.mcpInvocations - a.mcpInvocations || b.invocations - a.invocations;
        case 'error_rate_desc':
          return b.errorRatePct - a.errorRatePct || b.invocations - a.invocations;
        case 'spend_desc':
          return b.attributedUsd - a.attributedUsd || b.invocations - a.invocations;
        case 'users_desc':
          return b.uniqueUsers - a.uniqueUsers || b.invocations - a.invocations;
        case 'name_asc':
          return a.scopeName.localeCompare(b.scopeName);
        case 'invocations_desc':
        default:
          return b.invocations - a.invocations || b.attributedUsd - a.attributedUsd;
      }
    });
  }, [data.byScope, qLower, scopeSort]);

  const subKey = `${by}|${qLower}|${by === 'mcp' ? mcpSort : scopeSort}|${subPaging.pageSize}`;
  const subPage = subPaging.key === subKey ? subPaging.page : 1;
  const subPageSize = subPaging.pageSize;
  const setSubPage = (nextPage: number) =>
    setSubPaging((prev) => ({ ...prev, key: subKey, page: nextPage }));
  const setSubPageSize = (nextSize: number) =>
    setSubPaging({ key: `${by}|${qLower}|${by === 'mcp' ? mcpSort : scopeSort}|${nextSize}`, page: 1, pageSize: nextSize });

  const mcpTotalPages = Math.max(1, Math.ceil(sortedMcp.length / subPageSize));
  const safeMcpPage = Math.min(subPage, mcpTotalPages);
  const pagedMcp = sortedMcp.slice((safeMcpPage - 1) * subPageSize, safeMcpPage * subPageSize);

  const scopeTotalPages = Math.max(1, Math.ceil(sortedScope.length / subPageSize));
  const safeScopePage = Math.min(subPage, scopeTotalPages);
  const pagedScope = sortedScope.slice((safeScopePage - 1) * subPageSize, safeScopePage * subPageSize);

  const { totalTools, totalPages } = data.tablePagination;
  const scopeTabLabel = data.scope.scopeType === 'team' ? 'Users' : data.scope.scopeType === 'bu' ? 'Teams' : 'Business units';
  const none = (text: string, columns: number) => (
    <tr>
      <td colSpan={columns} className="!py-8 text-center text-muted">
        {text}
      </td>
    </tr>
  );

  return (
    <Card
      flush
      icon={Table2}
      title="Tool usage breakdown"
      finding={category === 'all' ? null : `Filtered to **${formatToolCategoryLabel(category)}**.`}
      action={
        can.canViewFinopsAndToolAudit ? (
          <Link to={{ page: 'costs', view: 'tools' }} className={`${linkClass} sm:inline-flex! items-center gap-1 whitespace-nowrap`}>
            Open tool &amp; MCP logs
            <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          </Link>
        ) : undefined
      }
      testId="tools-all-figures-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-[18px] pb-3.5">
        <Segmented
          label="Group by"
          testId="tools-table-tab"
          value={by}
          onChange={setBy}
          options={[
            { id: 'tools', label: 'Tools', count: totalTools },
            { id: 'mcp', label: 'MCP servers', count: sortedMcp.length },
            { id: 'scope', label: scopeTabLabel, count: sortedScope.length },
          ]}
        />
        <div className="flex flex-wrap items-center gap-2">
          <SearchField value={search} onChange={(q) => onFilter({ q: q || undefined })} label="Filter tools or MCP servers" placeholder="Find a tool or server" className="w-52" />
          <select
            aria-label="Filter by telemetry source"
            value={source}
            onChange={(e) => onFilter({ source: e.target.value === 'all' ? undefined : e.target.value })}
            className="ledger-input !w-auto"
          >
            <option value="all">All sources</option>
            <option value="gateway_wire">Gateway capture</option>
            <option value="client_otlp">Editor telemetry</option>
          </select>
          {by === 'tools' ? (
            <select aria-label="Sort tools" data-testid="tools-table-sort" value={sort} onChange={(e) => onSort(e.target.value as ToolSort)} className="ledger-input !w-auto">
              <option value="invocations_desc">Most called</option>
              <option value="spend_desc">Highest spend</option>
              <option value="error_rate_desc">Highest failure rate</option>
              <option value="latency_desc">Highest latency</option>
              <option value="name_asc">Name (A–Z)</option>
            </select>
          ) : by === 'mcp' ? (
            <select aria-label="Sort MCP servers" data-testid="tools-mcp-sort" value={mcpSort} onChange={(e) => setMcpSort(e.target.value as McpTableSort)} className="ledger-input !w-auto">
              <option value="invocations_desc">Most called</option>
              <option value="error_rate_desc">Highest failure rate</option>
              <option value="latency_desc">Highest latency</option>
              <option value="tokens_desc">Most returned tokens</option>
              <option value="spend_desc">Highest spend</option>
              <option value="name_asc">Name (A–Z)</option>
            </select>
          ) : (
            <select aria-label={`Sort ${scopeTabLabel.toLowerCase()}`} data-testid="tools-scope-sort" value={scopeSort} onChange={(e) => setScopeSort(e.target.value as ScopeToolSort)} className="ledger-input !w-auto">
              <option value="invocations_desc">Most called</option>
              <option value="mcp_desc">Most MCP calls</option>
              <option value="error_rate_desc">Highest failure rate</option>
              <option value="spend_desc">Highest spend</option>
              <option value="users_desc">Most users</option>
              <option value="name_asc">Name (A–Z)</option>
            </select>
          )}
        </div>
      </div>

      <Table
        key={by}
        bare
        label={by === 'tools' ? 'Tools' : by === 'mcp' ? 'MCP servers' : scopeTabLabel}
        minWidth={820}
        footer={
          by === 'tools' && totalTools > pageSize ? (
            <PaginationBar page={page} pageSize={pageSize} total={totalTools} totalPages={totalPages} onPageChange={onPage} onPageSizeChange={onPageSize} itemLabel="tools" />
          ) : by === 'mcp' && sortedMcp.length > subPageSize ? (
            <PaginationBar
              page={safeMcpPage}
              pageSize={subPageSize}
              total={sortedMcp.length}
              totalPages={mcpTotalPages}
              onPageChange={setSubPage}
              onPageSizeChange={setSubPageSize}
              itemLabel="MCP servers"
            />
          ) : by === 'scope' && sortedScope.length > subPageSize ? (
            <PaginationBar
              page={safeScopePage}
              pageSize={subPageSize}
              total={sortedScope.length}
              totalPages={scopeTotalPages}
              onPageChange={setSubPage}
              onPageSizeChange={setSubPageSize}
              itemLabel={scopeTabLabel.toLowerCase()}
            />
          ) : undefined
        }
      >
        {by === 'tools' ? (
          <>
            <thead>
              <tr>
                <Th>Tool</Th>
                <Th>Category</Th>
                <Th align="right">Calls</Th>
                <Th align="right">Failure rate</Th>
                <Th align="right">Median latency</Th>
                <Th align="right">Spend</Th>
                <Th align="right">Users</Th>
              </tr>
            </thead>
            <tbody>
              {data.topTools.length === 0
                ? none('No matching tools.', 7)
                : data.topTools.map((t) => (
                    <tr key={t.toolName}>
                      <td className="font-code font-medium text-ink">{t.toolName}</td>
                      <td className="text-mid">
                        <span className="inline-flex items-center gap-2">
                          <span aria-hidden="true" style={{ background: toolColor(t.category) }} className="size-[9px] shrink-0 rounded-[3px]" />
                          {formatToolCategoryLabel(t.category)}
                          {t.mcpServer ? <span className="font-code text-caption text-ink">{t.mcpServer}</span> : null}
                        </span>
                      </td>
                      <td className={right}>
                        <span className="font-semibold text-ink">{num(t.invocations)}</span> <span className="text-muted">({formatPercent(t.sharePct)})</span>
                      </td>
                      <td className={right}>
                        <Rate pct={t.errorRatePct} calls={t.invocations} />
                      </td>
                      <td className={cn(right, 'text-mid')}>{t.p50DurationMs !== null && t.p50DurationMs > 0 ? formatLatency(t.p50DurationMs) : 'Not reported'}</td>
                      <td title={formatUsdSubtitle(t.attributedUsd, 4) ?? undefined} className={cn(right, 'text-ink')}>
                        {formatMoney(t.attributedUsd)}
                      </td>
                      <td className={cn(right, 'text-mid')}>{num(t.uniqueUsers)}</td>
                    </tr>
                  ))}
            </tbody>
          </>
        ) : by === 'mcp' ? (
          <>
            <thead>
              <tr>
                <Th>MCP server</Th>
                <Th>Most used tools</Th>
                <Th align="right">Calls</Th>
                <Th align="right">Failure rate</Th>
                <Th align="right">Slowest 5%</Th>
                <Th align="right">Returned tokens</Th>
                <Th align="right">Spend</Th>
                <Th align="right">Users</Th>
              </tr>
            </thead>
            <tbody>
              {pagedMcp.length === 0
                ? none(qLower ? 'No matching MCP servers.' : 'No MCP server activity in this period.', 8)
                : pagedMcp.map((m) => (
                    <tr key={m.mcpServer}>
                      <td className="font-code font-semibold text-ink">{m.mcpServer}</td>
                      <td className="font-code text-caption text-mid">{m.topTools.join(', ')}</td>
                      <td className={right}>
                        <span className="font-semibold text-ink">{num(m.invocations)}</span> <span className="text-muted">({formatPercent(m.shareOfMcpPct)})</span>
                      </td>
                      <td className={right}>
                        <Rate pct={m.errorRatePct} calls={m.invocations} />
                      </td>
                      <td className={cn(right, 'text-mid')}>{m.p95DurationMs !== null && m.p95DurationMs > 0 ? formatLatency(m.p95DurationMs) : 'Not reported'}</td>
                      <td className={cn(right, 'text-mid')}>{formatTokens(m.resultEstTokens)}</td>
                      <td title={formatUsdSubtitle(m.attributedUsd, 4) ?? undefined} className={cn(right, 'text-ink')}>
                        {formatMoney(m.attributedUsd)}
                      </td>
                      <td className={cn(right, 'text-mid')}>{num(m.uniqueUsers)}</td>
                    </tr>
                  ))}
            </tbody>
          </>
        ) : (
          <>
            <thead>
              <tr>
                <Th>Name</Th>
                <Th>Most used tool</Th>
                <Th align="right">Calls</Th>
                <Th align="right">MCP calls</Th>
                <Th align="right">Failure rate</Th>
                <Th align="right">Spend</Th>
                <Th align="right">Users</Th>
              </tr>
            </thead>
            <tbody>
              {pagedScope.length === 0
                ? none(qLower ? `No matching ${scopeTabLabel.toLowerCase()}.` : 'No tool usage recorded in this period.', 7)
                : pagedScope.map((s) => (
                    <tr key={s.scopeId}>
                      <td>
                        <span className="font-medium text-ink">{s.scopeName}</span>
                        {s.subtitle ? <span className="block text-caption text-muted">{s.subtitle}</span> : null}
                      </td>
                      <td className="font-code text-caption text-mid">{s.topTool ?? 'None'}</td>
                      <td className={cn(right, 'font-semibold text-ink')}>{num(s.invocations)}</td>
                      <td className={cn(right, 'text-mid')}>{num(s.mcpInvocations)}</td>
                      <td className={right}>
                        <Rate pct={s.errorRatePct} calls={s.invocations} />
                      </td>
                      <td title={formatUsdSubtitle(s.attributedUsd, 4) ?? undefined} className={cn(right, 'text-ink')}>
                        {formatMoney(s.attributedUsd)}
                      </td>
                      <td className={cn(right, 'text-mid')}>{num(s.uniqueUsers)}</td>
                    </tr>
                  ))}
            </tbody>
          </>
        )}
      </Table>
    </Card>
  );
}
