import { useCallback, useEffect, useState } from 'react';
import type { AdminKeyRecord, PaginatedKeysResponse } from '@agy/shared';
import { AlertTriangle, KeyRound, RefreshCw, Search, ShieldOff } from 'lucide-react';
import { getAdminKeys, revokeAdminKey } from '../api/client';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { PaginationBar } from '../components/PaginationBar';
import { PrelineEmptyState } from '../components/preline/PrelinePrimitives';
import { StatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { formatDateTime } from '../utils/format';

type KeyStatusFilter = 'active' | 'expiring_soon' | 'expired' | 'revoked' | 'all';
type AuthPhaseFilter = 'all' | 'phase1_portal' | 'phase2_broker';

function formatAuthPhase(phase: AdminKeyRecord['authPhase']): string {
  switch (phase) {
    case 'phase1_portal':
      return 'Phase 1 (Testing)';
    case 'phase2_broker':
      return 'Phase 2 (Loopback)';
    case 'mtls_cert':
      return 'mTLS Cert';
    default:
      return phase;
  }
}

function keyStatusBadge(status: AdminKeyRecord['status']): {
  label: string;
  tone: 'healthy' | 'alert' | 'blocked' | 'neutral';
} {
  switch (status) {
    case 'active':
      return { label: 'ACTIVE', tone: 'healthy' };
    case 'expiring_soon':
      return { label: 'EXPIRING ≤ 7D', tone: 'alert' };
    case 'expired':
      return { label: 'EXPIRED', tone: 'neutral' };
    case 'revoked':
      return { label: 'REVOKED', tone: 'blocked' };
  }
}

export function ActiveKeysPage() {
  const { pushToast } = useToast();
  const [data, setData] = useState<PaginatedKeysResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<KeyStatusFilter>('active');
  const [authPhaseFilter, setAuthPhaseFilter] = useState<AuthPhaseFilter>('all');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const loadKeys = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getAdminKeys({
        status: statusFilter,
        authPhase: authPhaseFilter,
        search: search.trim() || undefined,
        page,
        pageSize,
      });
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load virtual keys');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, authPhaseFilter, search, page, pageSize]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadKeys();
    }, 120);
    return () => window.clearTimeout(timer);
  }, [loadKeys]);

  async function handleRevoke(key: AdminKeyRecord) {
    setRevokingId(key.keyId);
    try {
      await revokeAdminKey(key.keyId, 'admin_console_single_key_revocation');
      setConfirmRevokeId(null);
      pushToast({
        variant: 'success',
        title: `Revoked key ${key.keyPrefix}`,
        description: `Deleted from LiteLLM Gateway for ${key.userEmail} and logged to Admin Audit.`,
      });
      await loadKeys();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Key revocation failed',
        description: err instanceof Error ? err.message : 'Unable to revoke key',
      });
    } finally {
      setRevokingId(null);
    }
  }

  const summary = data?.summary;

  return (
    <div className="space-y-5" data-testid="active-keys-page">
      {/* Preline KPI Summary Strip */}
      <section className="grid grid-cols-2 gap-3.5 lg:grid-cols-5">
        <button
          type="button"
          onClick={() => {
            setStatusFilter('active');
            setAuthPhaseFilter('all');
            setPage(1);
          }}
          className={`preline-card p-4 text-left transition-colors hover:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
            statusFilter === 'active' && authPhaseFilter === 'all'
              ? 'border-plot ring-1 ring-plot/20'
              : ''
          }`}
        >
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">
            Active Virtual Keys
          </p>
          <p className="mt-1.5 font-mono-tabular text-[22px] font-semibold leading-tight text-ink">
            {summary ? summary.activeCount.toLocaleString() : '—'}
          </p>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter('expiring_soon');
            setPage(1);
          }}
          className={`preline-card p-4 text-left transition-colors hover:border-status-alert focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
            statusFilter === 'expiring_soon'
              ? 'border-status-alert-border ring-1 ring-status-alert/25'
              : ''
          }`}
        >
          <p className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-muted">
            <AlertTriangle className="h-3 w-3 text-status-alert" aria-hidden="true" />
            Expiring ≤ 7 Days
          </p>
          <p className="mt-1.5 font-mono-tabular text-[22px] font-semibold leading-tight text-status-alert">
            {summary ? summary.expiringWithin7dCount.toLocaleString() : '—'}
          </p>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter('active');
            setAuthPhaseFilter('phase1_portal');
            setPage(1);
          }}
          className={`preline-card p-4 text-left transition-colors hover:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
            authPhaseFilter === 'phase1_portal'
              ? 'border-plot ring-1 ring-plot/20'
              : ''
          }`}
        >
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">
            Phase 1 (Testing Only)
          </p>
          <p className="mt-1.5 font-mono-tabular text-[22px] font-semibold leading-tight text-ink">
            {summary ? summary.phase1ActiveCount.toLocaleString() : '—'}
          </p>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter('active');
            setAuthPhaseFilter('phase2_broker');
            setPage(1);
          }}
          className={`preline-card p-4 text-left transition-colors hover:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
            authPhaseFilter === 'phase2_broker'
              ? 'border-plot ring-1 ring-plot/20'
              : ''
          }`}
        >
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">
            Phase 2 (Loopback SSO)
          </p>
          <p className="mt-1.5 font-mono-tabular text-[22px] font-semibold leading-tight text-ink">
            {summary ? summary.phase2ActiveCount.toLocaleString() : '—'}
          </p>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter('revoked');
            setPage(1);
          }}
          className={`preline-card p-4 text-left transition-colors hover:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
            statusFilter === 'revoked' ? 'border-plot ring-1 ring-plot/20' : ''
          }`}
        >
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">
            Revoked Keys
          </p>
          <p className="mt-1.5 font-mono-tabular text-[22px] font-semibold leading-tight text-mid">
            {summary ? summary.revokedCount.toLocaleString() : '—'}
          </p>
        </button>
      </section>

      {/* Filter Bar */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
            <input
              id="keys-search-input"
              data-testid="keys-search-input"
              aria-label="Search virtual keys by email, alias, prefix, or team"
              type="text"
              placeholder="Search email, alias, prefix, team…"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              className="preline-search-soft h-9 pl-8.5 text-xs"
            />
          </div>

          <select
            id="keys-status-filter"
            aria-label="Filter keys by status"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as KeyStatusFilter);
              setPage(1);
            }}
            className="ledger-input h-9 w-40 py-1 text-xs"
          >
            <option value="active">Active Keys</option>
            <option value="expiring_soon">Expiring ≤ 7d</option>
            <option value="expired">Expired</option>
            <option value="revoked">Revoked</option>
            <option value="all">All Statuses</option>
          </select>

          <select
            id="keys-phase-filter"
            aria-label="Filter keys by auth phase"
            value={authPhaseFilter}
            onChange={(e) => {
              setAuthPhaseFilter(e.target.value as AuthPhaseFilter);
              setPage(1);
            }}
            className="ledger-input h-9 w-44 py-1 text-xs"
          >
            <option value="all">All Auth Phases</option>
            <option value="phase1_portal">Phase 1 (Testing)</option>
            <option value="phase2_broker">Phase 2 (Loopback)</option>
          </select>
        </div>

        <button
          type="button"
          id="keys-refresh-btn"
          onClick={() => void loadKeys()}
          className="ledger-btn-secondary h-9"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh
        </button>
      </div>

      {/* Paginated Key Ledger */}
      {error ? (
        <ErrorBanner message={error} onRetry={() => void loadKeys()} />
      ) : loading && !data ? (
        <LoadingLedger rows={6} />
      ) : !data || data.items.length === 0 ? (
        <div className="preline-card">
          <PrelineEmptyState
            title="No virtual keys match the current filters"
            description="Adjust status or search filters. Workstations using corporate mTLS certificates or DPoP enrollment authenticate without issuing static virtual keys."
            actionLabel={
              search || statusFilter !== 'all' || authPhaseFilter !== 'all'
                ? 'Clear Filters'
                : undefined
            }
            onAction={
              search || statusFilter !== 'all' || authPhaseFilter !== 'all'
                ? () => {
                    setSearch('');
                    setStatusFilter('all');
                    setAuthPhaseFilter('all');
                    setPage(1);
                  }
                : undefined
            }
          />
        </div>
      ) : (
        <section className="preline-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[840px] border-collapse text-left text-xs">
              <thead>
                <tr>
                  <th className="ledger-th">User</th>
                  <th className="ledger-th">BU / Team</th>
                  <th className="ledger-th">Key Prefix &amp; Alias</th>
                  <th className="ledger-th">Auth Phase</th>
                  <th className="ledger-th">Status</th>
                  <th className="ledger-th">Expires / Revoked</th>
                  <th className="ledger-th text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.items.map((item) => {
                  const badge = keyStatusBadge(item.status);
                  const canRevoke = item.status === 'active' || item.status === 'expiring_soon';
                  const isConfirming = confirmRevokeId === item.keyId;

                  return (
                    <tr
                      key={item.keyId}
                      data-testid={`key-row-${item.keyId}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="max-w-[195px] px-3.5 py-2.5">
                        <p className="truncate font-medium text-ink">{item.userDisplayName}</p>
                        <p className="truncate font-mono-tabular text-[11px] text-muted">
                          {item.userEmail}
                        </p>
                      </td>
                      <td className="max-w-[155px] px-3.5 py-2.5 text-[11.5px]">
                        <p className="truncate text-ink">{item.buName}</p>
                        <p className="truncate text-muted">{item.teamName}</p>
                      </td>
                      <td className="max-w-[175px] px-3.5 py-2.5 font-mono-tabular">
                        <p className="flex items-center gap-1.5 text-[11.5px] font-medium text-ink">
                          <KeyRound className="h-3 w-3 shrink-0 text-muted" aria-hidden="true" />
                          <span className="truncate">{item.keyPrefix}</span>
                        </p>
                        <p className="truncate text-[10.5px] text-muted">{item.keyAlias}</p>
                      </td>
                      <td className="px-3.5 py-2.5 text-[11.5px] text-mid whitespace-nowrap">
                        {formatAuthPhase(item.authPhase)}
                      </td>
                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                        <StatusTag label={badge.label} tone={badge.tone} mono />
                      </td>
                      <td className="px-3.5 py-2.5 font-mono-tabular text-[11px] text-mid whitespace-nowrap">
                        {item.revokedAt ? (
                          <div>
                            <p className="text-status-blocked">{formatDateTime(item.revokedAt)}</p>
                            {item.revokedReason ? (
                              <p className="text-[10px] text-muted">{item.revokedReason}</p>
                            ) : null}
                          </div>
                        ) : (
                          <div>
                            <p className="text-ink">{formatDateTime(item.expiresAt)}</p>
                            {item.daysRemaining !== null ? (
                              <p className="text-[10px] text-muted">
                                {item.daysRemaining}d remaining
                              </p>
                            ) : null}
                          </div>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                        {canRevoke ? (
                          isConfirming ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={revokingId === item.keyId}
                                onClick={() => void handleRevoke(item)}
                                className="rounded-lg bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50 dark:bg-red-600 dark:hover:bg-red-500"
                              >
                                {revokingId === item.keyId ? 'Revoking…' : 'Confirm'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmRevokeId(null)}
                                className="rounded-lg border border-line bg-card px-2 py-1 text-[11px] text-mid hover:bg-well"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              data-testid={`revoke-key-${item.keyId}`}
                              onClick={() => setConfirmRevokeId(item.keyId)}
                              className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1 text-[11px] font-medium text-status-blocked transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg"
                            >
                              <ShieldOff className="h-3 w-3" aria-hidden="true" />
                              Revoke
                            </button>
                          )
                        ) : (
                          <span className="text-[11px] text-muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {data.total > pageSize || page > 1 ? (
            <PaginationBar
              page={data.page}
              pageSize={data.pageSize}
              total={data.total}
              totalPages={data.totalPages}
              itemLabel="keys"
              onPageChange={setPage}
              onPageSizeChange={(sz) => {
                setPageSize(sz);
                setPage(1);
              }}
            />
          ) : null}
        </section>
      )}
    </div>
  );
}
