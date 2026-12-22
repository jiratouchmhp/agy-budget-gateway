import { useCallback, useEffect, useRef, useState } from 'react';
import type { AdminKeyRecord, PaginatedKeysResponse } from '@agy/shared';
import { RefreshCw, Search, X } from 'lucide-react';
import { getAdminKeys, revokeAdminKey } from '../../api/client';
import { useRoute } from '../../router';
import { formatDateTime } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { EmptyNote, LoadError, Skeleton, Stat } from '../ui/Page';

type KeyStatusFilter = 'active' | 'expiring_soon' | 'expired' | 'revoked' | 'all';
type KeyTypeFilter = 'all' | 'phase1_portal' | 'phase2_broker';

function parseKeyStatus(raw: string | undefined): KeyStatusFilter {
  if (raw === 'expiring_soon' || raw === 'expired' || raw === 'revoked' || raw === 'all') {
    return raw;
  }
  return 'active';
}

function parseKeyType(raw: string | undefined): KeyTypeFilter {
  if (raw === 'phase1_portal' || raw === 'phase2_broker') return raw;
  return 'all';
}

function formatKeyType(phase: AdminKeyRecord['authPhase']): string {
  switch (phase) {
    case 'phase1_portal':
      return 'Personal key';
    case 'phase2_broker':
      return 'Local sign-in key';
    case 'mtls_cert':
      return 'Device certificate';
    default:
      return phase;
  }
}

function renderNonNormalStatus(status: AdminKeyRecord['status']) {
  switch (status) {
    case 'expiring_soon':
      return <StatusTag label="Expiring soon" tone="alert" />;
    case 'expired':
      return <StatusTag label="Expired" tone="neutral" />;
    case 'revoked':
      return <StatusTag label="Revoked" tone="blocked" />;
    case 'active':
    default:
      return null;
  }
}

export function AccessKeysView() {
  const { route, setParams } = useRoute();
  const { pushToast } = useToast();

  const urlQ = route.params.q ?? '';
  const statusFilter = parseKeyStatus(route.params.status);
  const authPhaseFilter = parseKeyType(route.params.source);

  const [searchInput, setSearchInput] = useState(urlQ);
  const debounceRef = useRef<number | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [reloadTick, setReloadTick] = useState(0);

  const [data, setData] = useState<PaginatedKeysResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [keyToRevoke, setKeyToRevoke] = useState<AdminKeyRecord | null>(null);
  const [revoking, setRevoking] = useState(false);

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
  }, [statusFilter, authPhaseFilter, urlQ]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    getAdminKeys({
      status: statusFilter,
      authPhase: authPhaseFilter,
      search: urlQ || undefined,
      page,
      pageSize,
    })
      .then((res) => {
        if (active) setData(res);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load static keys.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [statusFilter, authPhaseFilter, urlQ, page, pageSize, reloadTick]);

  const handleSearchChange = useCallback(
    (next: string) => {
      setSearchInput(next);
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      debounceRef.current = window.setTimeout(() => {
        setParams({ q: next.trim() || undefined }, { replace: true });
      }, 200);
    },
    [setParams],
  );

  async function handleConfirmRevoke() {
    if (!keyToRevoke) return;
    const key = keyToRevoke;
    setRevoking(true);
    try {
      await revokeAdminKey(key.keyId, 'admin_console_single_key_revocation');
      setKeyToRevoke(null);
      pushToast({
        variant: 'success',
        title: `Revoked key ${key.keyPrefix}`,
        description: `Stopped gateway access for ${key.userEmail} and recorded the change in the audit log.`,
      });
      setReloadTick((t) => t + 1);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not revoke key',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setRevoking(false);
    }
  }

  const summary = data?.summary;
  const hasFilters = Boolean(urlQ || statusFilter !== 'active' || authPhaseFilter !== 'all');

  return (
    <div className="space-y-6" data-testid="active-keys-page">
      <p className="max-w-[72ch] text-body text-mid">
        Static keys for workstations that cannot use a managed device connection yet. Revoking a
        key stops it immediately.
      </p>

      {/* Quiet hairline summary metrics */}
      {summary ? (
        <div className="grid grid-cols-2 gap-6 border-y border-line py-4 sm:grid-cols-4">
          <Stat label="Active keys" value={summary.activeCount.toLocaleString('en-US')} />
          <Stat
            label="Expiring in 7 days"
            value={summary.expiringWithin7dCount.toLocaleString('en-US')}
            tone={summary.expiringWithin7dCount > 0 ? 'watch' : 'plain'}
            note={summary.expiringWithin7dCount > 0 ? 'Rotate soon' : undefined}
          />
          <Stat
            label="Personal keys"
            value={summary.phase1ActiveCount.toLocaleString('en-US')}
          />
          <Stat label="Revoked" value={summary.revokedCount.toLocaleString('en-US')} />
        </div>
      ) : null}

      {/* Filter toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              id="keys-search-input"
              data-testid="keys-search-input"
              aria-label="Search static keys by person, email, alias, or prefix"
              type="text"
              placeholder="Search person, alias, prefix…"
              value={searchInput}
              onChange={(e) => handleSearchChange(e.target.value)}
              className="preline-search-soft h-10 sm:h-9 pr-8 pl-8 text-small"
            />
            {searchInput ? (
              <button
                type="button"
                aria-label="Clear key search"
                onClick={() => handleSearchChange('')}
                className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <select
            id="keys-status-filter"
            aria-label="Filter keys by status"
            value={statusFilter}
            onChange={(e) =>
              setParams(
                { status: e.target.value === 'active' ? undefined : e.target.value },
                { replace: true },
              )
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            <option value="active">Active keys</option>
            <option value="expiring_soon">Expiring in 7 days</option>
            <option value="expired">Expired</option>
            <option value="revoked">Revoked</option>
            <option value="all">All statuses</option>
          </select>

          <select
            id="keys-phase-filter"
            aria-label="Filter keys by type"
            value={authPhaseFilter}
            onChange={(e) =>
              setParams(
                { source: e.target.value === 'all' ? undefined : e.target.value },
                { replace: true },
              )
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            <option value="all">All key types</option>
            <option value="phase1_portal">Personal key</option>
            <option value="phase2_broker">Local sign-in key</option>
          </select>

          {hasFilters ? (
            <button
              type="button"
              onClick={() => {
                setSearchInput('');
                setParams({ q: undefined, status: undefined, source: undefined }, { replace: true });
              }}
              className="ledger-btn-secondary h-10 sm:h-9 px-3 py-1"
            >
              Reset filters
            </button>
          ) : null}
        </div>

        <button
          type="button"
          id="keys-refresh-btn"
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
          what="Static keys"
          detail={error}
          onRetry={() => setReloadTick((t) => t + 1)}
        />
      ) : loading && !data ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : !data || data.items.length === 0 ? (
        <EmptyNote
          title={hasFilters ? 'No static keys match these filters' : 'No active static keys'}
          body="Workstations connected with managed device sign-in do not need static keys."
          action={
            hasFilters ? (
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  setParams({ q: undefined, status: 'all', source: undefined }, { replace: true });
                }}
                className="ledger-btn-secondary"
              >
                Show all keys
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
                  <th scope="col" className="ledger-th">Person</th>
                  <th scope="col" className="ledger-th">Unit and team</th>
                  <th scope="col" className="ledger-th">Key</th>
                  <th scope="col" className="ledger-th">Type</th>
                  <th scope="col" className="ledger-th">Expires</th>
                  <th scope="col" className="ledger-th text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.items.map((item) => {
                  const canRevoke = item.status === 'active' || item.status === 'expiring_soon';
                  const statusBadge = renderNonNormalStatus(item.status);
                  return (
                    <tr
                      key={item.keyId}
                      data-testid={`key-row-${item.keyId}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="max-w-[220px] px-3.5 py-3">
                        <p className="font-medium text-ink">{item.userDisplayName}</p>
                        <p className="truncate text-small text-muted" title={item.userEmail}>
                          {item.userEmail}
                        </p>
                      </td>
                      <td className="max-w-[180px] px-3.5 py-3 text-small">
                        <p className="text-ink">{item.buName}</p>
                        <p className="text-muted">{item.teamName}</p>
                      </td>
                      <td className="max-w-[220px] px-3.5 py-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-code text-small font-medium text-ink">
                            {item.keyPrefix}
                          </span>
                          {statusBadge}
                        </div>
                        <p className="truncate text-small text-muted" title={item.keyAlias}>
                          {item.keyAlias}
                        </p>
                      </td>
                      <td className="px-3.5 py-3 text-small text-mid whitespace-nowrap">
                        {formatKeyType(item.authPhase)}
                      </td>
                      <td className="px-3.5 py-3 font-mono-tabular text-small whitespace-nowrap">
                        {item.revokedAt ? (
                          <div>
                            <p className="text-status-blocked">
                              Revoked {formatDateTime(item.revokedAt)}
                            </p>
                            {item.revokedReason ? (
                              <p className="text-caption text-muted">{item.revokedReason}</p>
                            ) : null}
                          </div>
                        ) : (
                          <div>
                            <p className="text-ink">{formatDateTime(item.expiresAt)}</p>
                            {item.daysRemaining !== null ? (
                              <p className="text-caption text-muted">
                                {item.daysRemaining} {item.daysRemaining === 1 ? 'day' : 'days'} left
                              </p>
                            ) : null}
                          </div>
                        )}
                      </td>
                      <td className="px-3.5 py-3 text-right whitespace-nowrap">
                        {canRevoke ? (
                          <button
                            type="button"
                            data-testid={`revoke-key-${item.keyId}`}
                            onClick={() => setKeyToRevoke(item)}
                            className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small text-status-blocked"
                          >
                            Revoke
                          </button>
                        ) : (
                          <span className="text-small text-muted">—</span>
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
        </div>
      )}

      {keyToRevoke ? (
        <Dialog
          title={`Revoke key ${keyToRevoke.keyPrefix}?`}
          busy={revoking}
          onClose={() => setKeyToRevoke(null)}
          testId="revoke-key-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={revoking}
                onClick={() => setKeyToRevoke(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid={`confirm-revoke-key-${keyToRevoke.keyId}`}
                disabled={revoking}
                onClick={() => void handleConfirmRevoke()}
                className="ledger-btn-danger"
              >
                {revoking ? 'Revoking…' : 'Revoke key'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            This immediately stops{' '}
            <span className="font-code text-ink">{keyToRevoke.keyPrefix}</span> ({keyToRevoke.keyAlias}
            ) for <strong className="font-semibold text-ink">{keyToRevoke.userDisplayName}</strong>.
            Any tool still using this key will fail to connect.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
