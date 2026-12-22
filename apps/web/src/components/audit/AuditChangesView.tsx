import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AdminAuditEvent } from '@agy/shared';
import { ChevronDown, ChevronRight, RefreshCw, Search, X } from 'lucide-react';
import { exportAdminAuditUrl, getAdminAuditLogs } from '../../api/client';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { formatDateTime, formatRoleLabel } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { MenuButton, type MenuItem } from '../ui/Menu';
import { EmptyNote, LoadError, Skeleton } from '../ui/Page';
import {
  AUDIT_TIME_RANGES,
  computeAuditFromIso,
  formatAdminActionLabel,
  formatAdminTargetType,
  parseAuditTimeRange,
} from './auditUtils';

function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function AuditChangesView() {
  const { route, setParams } = useRoute();
  const { role, tree } = useSession();

  const urlQ = route.params.q ?? '';
  const timeRange = parseAuditTimeRange(route.params.range, '30d');
  const buFilter = route.params.scopeType === 'bu' ? (route.params.scopeId ?? '') : '';

  const [searchInput, setSearchInput] = useState(urlQ);
  const debounceRef = useRef<number | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [reloadTick, setReloadTick] = useState(0);

  const [events, setEvents] = useState<AdminAuditEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const buOptions = useMemo(
    () => (tree?.organizations?.[0]?.businessUnits ?? []).filter((b) => b.active),
    [tree],
  );
  const showBuFilter =
    buOptions.length > 1 && (!role || role === 'org_admin' || role === 'security_auditor');

  useEffect(() => {
    setSearchInput(urlQ);
  }, [urlQ]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    };
  }, []);

  useEffect(() => {
    setPage(1);
  }, [urlQ, timeRange, buFilter]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    getAdminAuditLogs({
      buId: buFilter || undefined,
      from: computeAuditFromIso(timeRange),
      search: urlQ || undefined,
      page,
      limit: pageSize,
    })
      .then((res) => {
        if (!active) return;
        setEvents(res.events);
        setTotal(res.total);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load admin changes.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [buFilter, timeRange, urlQ, page, pageSize, reloadTick]);

  const handleSearchChange = useCallback(
    (next: string) => {
      setSearchInput(next);
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      debounceRef.current = window.setTimeout(() => {
        setParams({ q: next.trim() || undefined }, { replace: true });
      }, 220);
    },
    [setParams],
  );

  const exportItems = useMemo<MenuItem[]>(() => {
    const params = {
      buId: buFilter || undefined,
      from: computeAuditFromIso(timeRange),
      search: urlQ || undefined,
    };
    return [
      {
        id: 'csv',
        label: 'Export CSV',
        hint: 'Spreadsheet-ready table matching your filters',
        href: exportAdminAuditUrl('csv', params),
        disabled: events.length === 0,
      },
      {
        id: 'ndjson',
        label: 'Export NDJSON',
        hint: 'Line-delimited JSON for log pipelines',
        href: exportAdminAuditUrl('ndjson', params),
        disabled: events.length === 0,
      },
    ];
  }, [buFilter, timeRange, urlQ, events.length]);

  const hasFilters = Boolean(urlQ || buFilter);

  return (
    <div className="space-y-5" data-testid="admin-audit-table">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <p className="max-w-[72ch] text-body text-mid">
          Permanent record of changes to budgets, roles, models, sign-in settings, and access.
        </p>
        <MenuButton label="Export" items={exportItems} testId="audit-changes-export-menu" />
      </div>

      {/* Filter toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Time range"
            className="inline-flex h-10 sm:h-9 items-center rounded-lg border border-line bg-well p-0.5"
          >
            {AUDIT_TIME_RANGES.map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={timeRange === opt.id}
                onClick={() =>
                  setParams({ range: opt.id === '30d' ? undefined : opt.id }, { replace: true })
                }
                className={`rounded-md px-2.5 py-1 text-small font-medium transition-colors ${
                  timeRange === opt.id
                    ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                    : 'text-mid hover:text-ink'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              type="text"
              data-testid="audit-changes-search"
              aria-label="Search admin changes by person, action, or summary"
              value={searchInput}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder="Search person or change…"
              className="preline-search-soft h-10 sm:h-9 pr-8 pl-8 text-small"
            />
            {searchInput ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => handleSearchChange('')}
                className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          {showBuFilter ? (
            <select
              aria-label="Filter by business unit"
              value={buFilter}
              onChange={(e) => {
                const next = e.target.value;
                setParams(
                  next
                    ? { scopeType: 'bu', scopeId: next }
                    : { scopeType: undefined, scopeId: undefined },
                  { replace: true },
                );
              }}
              className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none"
            >
              <option value="">All units</option>
              {buOptions.map((b) => (
                <option key={b.buId} value={b.buId}>
                  {b.name}
                </option>
              ))}
            </select>
          ) : null}

          {hasFilters ? (
            <button
              type="button"
              onClick={() => {
                setSearchInput('');
                setParams(
                  { q: undefined, scopeType: undefined, scopeId: undefined },
                  { replace: true },
                );
              }}
              className="ledger-btn-secondary h-10 sm:h-9 px-3 py-1"
            >
              Clear filters
            </button>
          ) : null}
        </div>

        <button
          type="button"
          onClick={() => setReloadTick((t) => t + 1)}
          disabled={loading}
          className="ledger-btn-secondary h-10 sm:h-9"
        >
          <RefreshCw
            className={`size-3.5 ${loading ? 'animate-spin' : ''}`}
            strokeWidth={1.75}
            aria-hidden="true"
          />
          Refresh
        </button>
      </div>

      {/* Table */}
      {error ? (
        <LoadError
          what="Admin changes"
          detail={error}
          onRetry={() => setReloadTick((t) => t + 1)}
        />
      ) : loading && events.length === 0 ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-72 w-full" />
        </div>
      ) : events.length === 0 ? (
        <EmptyNote
          title={hasFilters ? 'No admin changes match these filters' : 'No admin changes recorded'}
          body="Changes to caps, roles, models, sign-in sources, and access appear here automatically."
          action={
            hasFilters || timeRange !== 'all' ? (
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  setParams(
                    { q: undefined, range: 'all', scopeType: undefined, scopeId: undefined },
                    { replace: true },
                  );
                }}
                className="ledger-btn-secondary"
              >
                Show all time
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-card">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] border-collapse text-left text-body">
              <thead>
                <tr>
                  <th scope="col" className="ledger-th">Time</th>
                  <th scope="col" className="ledger-th">Changed by</th>
                  <th scope="col" className="ledger-th">Change</th>
                  <th scope="col" className="ledger-th">Summary</th>
                  <th scope="col" className="ledger-th text-right">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {events.map((ev) => {
                  const isExpanded = Boolean(expandedIds[ev.auditId]);
                  const hasDiff = Boolean(ev.beforeJson || ev.afterJson || ev.clientIp || ev.requestId);
                  return (
                    <React.Fragment key={ev.auditId}>
                      <tr
                        data-testid={`admin-audit-row-${ev.auditId}`}
                        className="transition-colors hover:bg-surface-hover"
                      >
                        <td className="px-3.5 py-3 font-mono-tabular text-small text-muted whitespace-nowrap">
                          {formatDateTime(ev.eventTs)}
                        </td>
                        <td className="max-w-[220px] px-3.5 py-3">
                          <p className="truncate font-medium text-ink" title={ev.actorEmail}>
                            {ev.actorEmail}
                          </p>
                          {ev.actorRole ? (
                            <p className="text-caption text-muted">
                              {formatRoleLabel(ev.actorRole)}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-3.5 py-3 whitespace-nowrap">
                          <p className="font-medium text-ink" title={ev.action}>
                            {formatAdminActionLabel(ev.action)}
                          </p>
                          <p className="text-caption text-muted">
                            {formatAdminTargetType(ev.targetType)}
                          </p>
                        </td>
                        <td className="px-3.5 py-3 text-small text-mid">
                          {ev.summary || `${formatAdminTargetType(ev.targetType)} ${ev.targetId}`}
                        </td>
                        <td className="px-3.5 py-3 text-right whitespace-nowrap">
                          {hasDiff ? (
                            <button
                              type="button"
                              aria-expanded={isExpanded}
                              aria-label={isExpanded ? 'Hide change details' : 'Show change details'}
                              onClick={() =>
                                setExpandedIds((prev) => ({
                                  ...prev,
                                  [ev.auditId]: !prev[ev.auditId],
                                }))
                              }
                              className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small"
                            >
                              {isExpanded ? (
                                <ChevronDown className="size-3.5" aria-hidden="true" />
                              ) : (
                                <ChevronRight className="size-3.5" aria-hidden="true" />
                              )}
                              {isExpanded ? 'Hide' : 'Details'}
                            </button>
                          ) : (
                            <span className="text-small text-muted">—</span>
                          )}
                        </td>
                      </tr>

                      {isExpanded ? (
                        <tr
                          data-testid={`admin-audit-detail-${ev.auditId}`}
                          className="bg-paper/70"
                        >
                          <td colSpan={5} className="px-5 py-4 text-small">
                            <div className="space-y-3">
                              <div className="flex flex-wrap items-center gap-x-5 gap-y-1 font-mono-tabular text-caption text-muted">
                                <span>
                                  Target ID: <strong className="text-ink">{ev.targetId}</strong>
                                </span>
                                {ev.clientIp ? (
                                  <span>
                                    Client IP: <strong className="text-ink">{ev.clientIp}</strong>
                                  </span>
                                ) : null}
                                {ev.requestId ? (
                                  <span>
                                    Request ID: <strong className="text-ink">{ev.requestId}</strong>
                                  </span>
                                ) : null}
                                {ev.authSource ? (
                                  <span>
                                    Sign-in method:{' '}
                                    <strong className="text-ink">{ev.authSource}</strong>
                                  </span>
                                ) : null}
                              </div>

                              {ev.beforeJson || ev.afterJson ? (
                                <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                                  {ev.beforeJson ? (
                                    <div>
                                      <p className="mb-1 text-caption font-semibold text-muted">
                                        Before
                                      </p>
                                      <pre className="max-h-48 overflow-auto rounded-lg border border-line bg-card p-3 font-code text-caption text-mid whitespace-pre-wrap">
                                        {prettyJson(ev.beforeJson)}
                                      </pre>
                                    </div>
                                  ) : null}
                                  {ev.afterJson ? (
                                    <div>
                                      <p className="mb-1 text-caption font-semibold text-muted">
                                        After
                                      </p>
                                      <pre className="max-h-48 overflow-auto rounded-lg border border-line bg-card p-3 font-code text-caption text-ink whitespace-pre-wrap">
                                        {prettyJson(ev.afterJson)}
                                      </pre>
                                    </div>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          {total > pageSize || page > 1 ? (
            <PaginationBar
              page={page}
              pageSize={pageSize}
              total={total}
              totalPages={Math.max(1, Math.ceil(total / pageSize))}
              itemLabel="changes"
              onPageChange={setPage}
              onPageSizeChange={(sz) => {
                setPageSize(sz);
                setPage(1);
              }}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
