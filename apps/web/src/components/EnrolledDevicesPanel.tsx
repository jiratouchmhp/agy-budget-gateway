import { useCallback, useEffect, useState } from 'react';
import type { EnrolledDevice, PaginatedDevicesResponse, UserRole } from '@agy/shared';
import { Laptop, RefreshCw, Search, ShieldOff } from 'lucide-react';
import { getBrokerDevices, revokeBrokerDevice } from '../api/client';
import { usePortalLocale } from '../i18n/portalCopy';
import { EmptyState, ErrorBanner, LoadingLedger } from './PageState';
import { PaginationBar } from './PaginationBar';
import { StatusTag } from './StatusTag';
import { useToast } from './ToastProvider';
import { formatDateTime, formatRelativeTime } from '../utils/format';

type DeviceStatusFilter = 'active' | 'revoked' | 'all';

export interface EnrolledDevicesPanelProps {
  mode: 'self' | 'admin';
  userId?: string;
  userRole?: UserRole | null;
  maxDevicesPerUser?: number;
  initialDevices?: EnrolledDevice[];
  onDeviceRevoked?: () => void;
}

function formatOsLabel(os: string, arch: string): string {
  const lower = os.toLowerCase();
  const osPretty =
    lower === 'darwin' || lower === 'macos'
      ? 'macOS'
      : lower === 'windows'
        ? 'Windows'
        : lower === 'linux'
          ? 'Linux'
          : os;
  return arch ? `${osPretty} / ${arch}` : osPretty;
}

function truncateThumbprint(jkt: string): string {
  if (jkt.length <= 16) return jkt;
  return `${jkt.slice(0, 12)}…${jkt.slice(-4)}`;
}

export function EnrolledDevicesPanel({
  mode,
  userId,
  userRole = null,
  maxDevicesPerUser = 2,
  initialDevices,
  onDeviceRevoked,
}: EnrolledDevicesPanelProps) {
  const { pushToast } = useToast();
  const { copy } = usePortalLocale();
  const td = copy.devices;
  const [data, setData] = useState<PaginatedDevicesResponse | null>(() =>
    mode === 'self' && initialDevices
      ? {
          generatedAt: new Date().toISOString(),
          items: initialDevices,
          total: initialDevices.length,
          page: 1,
          pageSize: 25,
          totalPages: 1,
        }
      : null,
  );
  const [loading, setLoading] = useState(!(mode === 'self' && initialDevices));
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<DeviceStatusFilter>(
    mode === 'self' ? 'all' : 'active',
  );
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const canRevokeRole = userRole !== 'finops_viewer';

  useEffect(() => {
    if (mode === 'self' && initialDevices) {
      setData({
        generatedAt: new Date().toISOString(),
        items: initialDevices,
        total: initialDevices.length,
        page: 1,
        pageSize: 25,
        totalPages: 1,
      });
    }
  }, [mode, initialDevices]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search.trim());
      setPage(1);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [search]);

  const loadDevices = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const res = await getBrokerDevices(
          {
            status: statusFilter,
            userId: mode === 'self' ? userId : undefined,
            search: mode === 'admin' ? debouncedSearch || undefined : undefined,
            page,
            pageSize,
          },
          { signal },
        );
        setData(res);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Unable to load enrolled devices');
      } finally {
        setLoading(false);
      }
    },
    [mode, userId, statusFilter, debouncedSearch, page, pageSize],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadDevices(controller.signal);
    return () => controller.abort();
  }, [loadDevices]);

  async function handleRevoke(device: EnrolledDevice) {
    setRevokingId(device.deviceId);
    try {
      const reason = mode === 'self' ? 'user_revoked_from_portal' : 'admin_revoked_from_console';
      await revokeBrokerDevice(device.deviceId, reason);
      setConfirmRevokeId(null);
      pushToast({
        variant: 'success',
        title: mode === 'self' ? `${td.toastRevokedTitle} ${device.deviceName}` : `Revoked ${device.deviceName}`,
        description:
          mode === 'self'
            ? td.toastRevokedDesc
            : `Revoked DPoP device for ${device.userEmail} and blocked active tokens in Redis.`,
      });
      await loadDevices();
      onDeviceRevoked?.();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: mode === 'self' ? td.toastRevokeFailed : 'Device revocation failed',
        description: err instanceof Error ? err.message : 'Unable to revoke enrolled device',
      });
    } finally {
      setRevokingId(null);
    }
  }

  const items = data?.items ?? [];
  const activeSelfCount = items.filter((d) => d.status === 'active').length;

  // Compact embedded layout for Developer Portal ("My Workspace")
  if (mode === 'self') {
    return (
      <div data-testid="enrolled-devices-self-panel" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Laptop className="h-3.5 w-3.5 text-mid" strokeWidth={1.75} />
            <h3 className="text-xs font-semibold text-ink">{td.title}</h3>
            <span
              data-testid="enrolled-devices-quota"
              className="rounded-md border border-line bg-well px-1.5 py-0.5 font-mono-tabular text-[11px] font-semibold text-ink"
            >
              {activeSelfCount} / {maxDevicesPerUser} {td.quotaUnit}
            </span>
          </div>
          <button
            type="button"
            id="btn-refresh-my-devices"
            onClick={() => void loadDevices()}
            disabled={loading}
            className="ledger-btn-secondary h-7 px-2 text-[11px]"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.75} />
            {copy.common.refresh}
          </button>
        </div>

        {error ? (
          <ErrorBanner message={error} onRetry={() => void loadDevices()} />
        ) : items.length === 0 ? (
          <div className="rounded-lg border border-line bg-paper px-4 py-4 text-xs text-muted">
            {td.empty}
          </div>
        ) : (
          <div className="divide-y divide-line rounded-lg border border-line bg-card text-xs">
            {items.map((dev) => {
              const isActive = dev.status === 'active';
              const isConfirming = confirmRevokeId === dev.deviceId;
              return (
                <div
                  key={dev.deviceId}
                  data-testid={`self-device-row-${dev.deviceId}`}
                  className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-ink">{dev.deviceName}</span>
                      <StatusTag
                        label={isActive ? copy.common.active : copy.common.revoked}
                        tone={isActive ? 'healthy' : 'blocked'}
                        mono
                      />
                      <span className="font-mono-tabular text-[11px] text-mid">
                        {formatOsLabel(dev.os, dev.arch)}
                      </span>
                      {dev.clientVersion && dev.clientVersion !== 'unknown' ? (
                        <span className="font-mono-tabular text-[10.5px] text-muted">
                          v{dev.clientVersion}
                        </span>
                      ) : null}
                    </div>
                    <p className="font-mono-tabular text-[11px] text-muted">
                      {td.keyPrefix} {truncateThumbprint(dev.jwkThumbprint)} ·{' '}
                      {isActive
                        ? `${td.lastSeenPrefix} ${formatRelativeTime(dev.lastSeenAt)}`
                        : `${td.revokedPrefix} ${formatDateTime(dev.revokedAt)}${dev.revokeReason ? ` (${dev.revokeReason})` : ''}`}
                    </p>
                  </div>

                  {isActive && canRevokeRole ? (
                    isConfirming ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          data-testid={`confirm-revoke-device-${dev.deviceId}`}
                          disabled={revokingId === dev.deviceId}
                          onClick={() => void handleRevoke(dev)}
                          className="rounded-md bg-status-blocked px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                        >
                          {revokingId === dev.deviceId ? td.btnRevoking : td.btnConfirmRevoke}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRevokeId(null)}
                          className="ledger-btn-secondary px-2 py-1 text-[11px]"
                        >
                          {copy.common.cancel}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        data-testid={`revoke-device-${dev.deviceId}`}
                        onClick={() => setConfirmRevokeId(dev.deviceId)}
                        className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2.5 py-1 text-[11px] font-medium text-status-blocked transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg"
                      >
                        <ShieldOff className="h-3 w-3" strokeWidth={1.75} />
                        {td.btnRevoke}
                      </button>
                    )
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // Admin inventory table layout (scales cleanly to 10,000+ citizens via server pagination)
  return (
    <div className="space-y-4" data-testid="enrolled-devices-admin-panel">
      {/* Filter & Search Bar */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-72">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
            />
            <input
              id="devices-search-input"
              data-testid="devices-search-input"
              aria-label="Search enrolled devices by user email, device name, OS, or key thumbprint"
              type="text"
              placeholder="Search user email, device name, OS, JKT…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="ledger-input h-9 pl-8.5 text-xs"
            />
          </div>

          <select
            id="devices-status-filter"
            data-testid="devices-status-filter"
            aria-label="Filter devices by status"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as DeviceStatusFilter);
              setPage(1);
            }}
            className="ledger-input h-9 w-40 py-1 text-xs"
          >
            <option value="active">Active Devices</option>
            <option value="revoked">Revoked Devices</option>
            <option value="all">All Statuses</option>
          </select>

          {data ? (
            <span className="font-mono-tabular text-xs text-muted">
              {data.total.toLocaleString('en-US')} total
            </span>
          ) : null}
        </div>

        <button
          type="button"
          id="devices-refresh-btn"
          onClick={() => void loadDevices()}
          disabled={loading}
          className="ledger-btn-secondary h-9"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.75} />
          Refresh
        </button>
      </div>

      {/* Server-Paginated Device Inventory */}
      {error ? (
        <ErrorBanner message={error} onRetry={() => void loadDevices()} />
      ) : loading && !data ? (
        <LoadingLedger rows={6} />
      ) : !data || data.items.length === 0 ? (
        <div className="ledger-surface">
          <EmptyState
            title="No enrolled DPoP devices match the current filters"
            description="Workstations appear here automatically once users enroll via agy-connect login or seamless Partner Portal handoff."
          />
        </div>
      ) : (
        <section className="ledger-surface overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[920px] border-collapse text-left text-xs">
              <thead>
                <tr>
                  <th className="ledger-th">User / Citizen</th>
                  <th className="ledger-th">Device &amp; DPoP Key</th>
                  <th className="ledger-th">Platform</th>
                  <th className="ledger-th">Status</th>
                  <th className="ledger-th">Last Seen / Enrolled</th>
                  <th className="ledger-th text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.items.map((dev) => {
                  const isActive = dev.status === 'active';
                  const isConfirming = confirmRevokeId === dev.deviceId;

                  return (
                    <tr
                      key={dev.deviceId}
                      data-testid={`device-row-${dev.deviceId}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="px-3.5 py-2.5">
                        <p className="font-medium text-ink">
                          {dev.userDisplayName || dev.userEmail}
                        </p>
                        <p className="font-mono-tabular text-[11px] text-muted">{dev.userEmail}</p>
                      </td>
                      <td className="px-3.5 py-2.5">
                        <p className="flex items-center gap-1.5 font-medium text-ink">
                          <Laptop className="h-3.5 w-3.5 shrink-0 text-muted" strokeWidth={1.75} />
                          <span>{dev.deviceName}</span>
                        </p>
                        <p
                          title={dev.jwkThumbprint}
                          className="font-mono-tabular text-[10.5px] text-muted"
                        >
                          JKT {truncateThumbprint(dev.jwkThumbprint)}
                        </p>
                      </td>
                      <td className="px-3.5 py-2.5 font-mono-tabular text-[11.5px] text-mid whitespace-nowrap">
                        <p>{formatOsLabel(dev.os, dev.arch)}</p>
                        <p className="text-[10.5px] text-muted">
                          {dev.clientVersion && dev.clientVersion !== 'unknown'
                            ? `agy-connect ${dev.clientVersion}`
                            : 'agy-connect'}
                        </p>
                      </td>
                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                        <StatusTag
                          label={isActive ? 'ACTIVE' : 'REVOKED'}
                          tone={isActive ? 'healthy' : 'blocked'}
                          mono
                        />
                      </td>
                      <td className="px-3.5 py-2.5 font-mono-tabular text-[11px] text-mid whitespace-nowrap">
                        {isActive ? (
                          <div>
                            <p className="text-ink">{formatRelativeTime(dev.lastSeenAt)}</p>
                            <p className="text-[10px] text-muted">
                              Enrolled {formatDateTime(dev.createdAt)}
                            </p>
                          </div>
                        ) : (
                          <div>
                            <p className="text-status-blocked">{formatDateTime(dev.revokedAt)}</p>
                            {dev.revokeReason ? (
                              <p className="text-[10px] text-muted">{dev.revokeReason}</p>
                            ) : null}
                          </div>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                        {isActive && canRevokeRole ? (
                          isConfirming ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                data-testid={`admin-confirm-revoke-device-${dev.deviceId}`}
                                disabled={revokingId === dev.deviceId}
                                onClick={() => void handleRevoke(dev)}
                                className="rounded-md bg-status-blocked px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                              >
                                {revokingId === dev.deviceId ? 'Revoking…' : 'Confirm'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmRevokeId(null)}
                                className="rounded-md border border-line bg-card px-2 py-1 text-[11px] text-mid hover:bg-well"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              data-testid={`admin-revoke-device-${dev.deviceId}`}
                              onClick={() => setConfirmRevokeId(dev.deviceId)}
                              className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2.5 py-1 text-[11px] font-medium text-status-blocked transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg"
                            >
                              <ShieldOff className="h-3 w-3" strokeWidth={1.75} />
                              Revoke Device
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
              itemLabel="devices"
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
