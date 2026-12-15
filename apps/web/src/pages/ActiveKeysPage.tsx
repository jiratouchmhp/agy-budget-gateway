import { useCallback, useEffect, useState } from 'react';
import type { AdminKeyRecord, PaginatedKeysResponse } from '@agy/shared';
import { AlertTriangle, KeyRound, RefreshCw, Search, ShieldOff } from 'lucide-react';
import { getAdminKeys, revokeAdminKey } from '../api/client';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { PaginationBar } from '../components/PaginationBar';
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
      {/* KPI Summary Strip */}
      <section className="grid grid-cols-2 gap-3.5 lg:grid-cols-5">
        <button
          type="button"
          onClick={() => {
            setStatusFilter('active');
            setPage(1);
          }}
          className="ledger-surface p-3.5 text-left transition-colors hover:border-accent"
        >
          <p className="text-[11px] font-medium text-ink-muted">Active Virtual Keys</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-ink-primary">
            {summary ? summary.activeCount.toLocaleString() : '—'}
          </p>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter('expiring_soon');
            setPage(1);
          }}
          className="ledger-surface p-3.5 text-left transition-colors hover:border-status-alert"
        >
          <p className="flex items-center gap-1 text-[11px] font-medium text-ink-muted">
            <AlertTriangle className="h-3 w-3 text-status-alert" />
            Expiring ≤ 7 Days
          </p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-status-alert">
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
          className="ledger-surface p-3.5 text-left transition-colors hover:border-accent"
        >
          <p className="text-[11px] font-medium text-ink-muted">Phase 1 (Testing Only)</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-ink-primary">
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
          className="ledger-surface p-3.5 text-left transition-colors hover:border-accent"
        >
          <p className="text-[11px] font-medium text-ink-muted">Phase 2 (Loopback SSO)</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-ink-primary">
            {summary ? summary.phase2ActiveCount.toLocaleString() : '—'}
          </p>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter('revoked');
            setPage(1);
          }}
          className="ledger-surface p-3.5 text-left transition-colors hover:border-accent"
        >
          <p className="text-[11px] font-medium text-ink-muted">Revoked Keys</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-ink-secondary">
            {summary ? summary.revokedCount.toLocaleString() : '—'}
          </p>
        </button>
      </section>

      {/* Filter Bar */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted" />
            <input
              id="keys-search-input"
              data-testid="keys-search-input"
              type="text"
              placeholder="Search email, alias, prefix, team…"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              className="ledger-input h-9 pl-8.5 text-xs"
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
        <div className="ledger-surface">
          <EmptyState
            title="No virtual keys match the current filters"
            description="Adjust status or search filters. Workstations using corporate mTLS certificates authenticate without issuing static virtual keys."
          />
        </div>
      ) : (
        <section className="ledger-surface overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[920px] border-collapse text-left text-xs">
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
              <tbody className="divide-y divide-border">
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
                      <td className="px-3.5 py-2.5">
                        <p className="font-medium text-ink-primary">{item.userDisplayName}</p>
                        <p className="font-mono-tabular text-[11px] text-ink-muted">
                          {item.userEmail}
                        </p>
                      </td>
                      <td className="px-3.5 py-2.5 text-[11.5px]">
                        <p className="text-ink-primary">{item.buName}</p>
                        <p className="text-ink-muted">{item.teamName}</p>
                      </td>
                      <td className="px-3.5 py-2.5 font-mono-tabular">
                        <p className="flex items-center gap-1.5 text-[11.5px] font-medium text-ink-primary">
                          <KeyRound className="h-3 w-3 text-ink-muted" />
                          {item.keyPrefix}
                        </p>
                        <p className="text-[10.5px] text-ink-muted">{item.keyAlias}</p>
                      </td>
                      <td className="px-3.5 py-2.5 text-[11.5px] text-ink-secondary whitespace-nowrap">
                        {formatAuthPhase(item.authPhase)}
                      </td>
                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                        <StatusTag label={badge.label} tone={badge.tone} mono />
                      </td>
                      <td className="px-3.5 py-2.5 font-mono-tabular text-[11px] text-ink-secondary whitespace-nowrap">
                        {item.revokedAt ? (
                          <div>
                            <p className="text-status-blocked">{formatDateTime(item.revokedAt)}</p>
                            {item.revokedReason ? (
                              <p className="text-[10px] text-ink-muted">{item.revokedReason}</p>
                            ) : null}
                          </div>
                        ) : (
                          <div>
                            <p>{formatDateTime(item.expiresAt)}</p>
                            {item.daysRemaining !== null ? (
                              <p className="text-[10px] text-ink-muted">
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
                                className="rounded bg-status-blocked px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                              >
                                {revokingId === item.keyId ? 'Revoking…' : 'Confirm'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmRevokeId(null)}
                                className="rounded border border-border px-2 py-1 text-[11px] text-ink-secondary hover:bg-surface-hover"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              data-testid={`revoke-key-${item.keyId}`}
                              onClick={() => setConfirmRevokeId(item.keyId)}
                              className="inline-flex items-center gap-1 rounded border border-border bg-surface px-2.5 py-1 text-[11px] font-medium text-status-blocked transition-colors hover:border-status-blocked hover:bg-status-blocked-bg"
                            >
                              <ShieldOff className="h-3 w-3" />
                              Revoke
                            </button>
                          )
                        ) : (
                          <span className="text-[11px] text-ink-muted">—</span>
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
