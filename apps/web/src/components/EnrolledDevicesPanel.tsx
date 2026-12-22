import { useCallback, useEffect, useRef, useState } from 'react';
import type { EnrolledDevice, PaginatedDevicesResponse, UserRole } from '@agy/shared';
import {
  Clock,
  KeyRound,
  Laptop,
  Monitor,
  RefreshCw,
  Search,
  ShieldOff,
  Terminal,
  X,
} from 'lucide-react';
import { getBrokerDevices, revokeBrokerDevice } from '../api/client';
import { usePortalLocale } from '../i18n/portalCopy';
import { formatDateTime, formatRelativeTime } from '../utils/format';
import { PaginationBar } from './PaginationBar';
import { StatusTag } from './StatusTag';
import { useToast } from './ToastProvider';
import { Dialog } from './ui/Dialog';
import { EmptyNote, LoadError, Skeleton } from './ui/Page';

export type DeviceStatusFilter = 'active' | 'revoked' | 'all';

export interface EnrolledDevicesPanelProps {
  mode: 'self' | 'admin';
  userId?: string;
  userRole?: UserRole | null;
  maxDevicesPerUser?: number;
  initialDevices?: EnrolledDevice[];
  onDeviceRevoked?: () => void;
  /** Optional controlled URL filters for the admin Devices view. */
  searchParam?: string;
  statusParam?: DeviceStatusFilter;
  onSearchParamChange?: (next: string) => void;
  onStatusParamChange?: (next: DeviceStatusFilter) => void;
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
  return arch ? `${osPretty} (${arch})` : osPretty;
}

function renderOsIcon(os: string, className = 'size-4') {
  const lower = os.toLowerCase();
  if (lower === 'windows') {
    return <Monitor className={className} strokeWidth={1.75} aria-hidden="true" />;
  }
  if (lower === 'linux') {
    return <Terminal className={className} strokeWidth={1.75} aria-hidden="true" />;
  }
  return <Laptop className={className} strokeWidth={1.75} aria-hidden="true" />;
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
  searchParam,
  statusParam,
  onSearchParamChange,
  onStatusParamChange,
}: EnrolledDevicesPanelProps) {
  const { pushToast } = useToast();
  const { copy } = usePortalLocale();
  const td = copy.devices;

  const isControlledStatus = statusParam !== undefined;
  const [internalStatus, setInternalStatus] = useState<DeviceStatusFilter>(
    mode === 'self' ? 'all' : 'active',
  );
  const statusFilter: DeviceStatusFilter = isControlledStatus ? statusParam : internalStatus;

  const [searchInput, setSearchInput] = useState(searchParam ?? '');
  const [internalQuery, setInternalQuery] = useState((searchParam ?? '').trim());
  const debounceRef = useRef<number | null>(null);
  const query = searchParam !== undefined ? searchParam.trim() : internalQuery;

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
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [reloadTick, setReloadTick] = useState(0);

  const [deviceToRevoke, setDeviceToRevoke] = useState<EnrolledDevice | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const canRevokeRole = userRole !== 'finops_viewer';

  useEffect(() => {
    if (searchParam !== undefined) {
      setSearchInput(searchParam);
    }
  }, [searchParam]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    };
  }, []);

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

  // Reset to page 1 when filters change
  useEffect(() => {
    setPage(1);
  }, [statusFilter, query]);

  const fetchDevices = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const res = await getBrokerDevices(
          {
            status: statusFilter,
            userId: mode === 'self' ? userId : undefined,
            search: mode === 'admin' ? query || undefined : undefined,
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
        if (!signal?.aborted) setLoading(false);
      }
    },
    [mode, userId, statusFilter, query, page, pageSize],
  );

  useEffect(() => {
    const controller = new AbortController();
    void fetchDevices(controller.signal);
    return () => controller.abort();
  }, [fetchDevices, reloadTick]);

  function handleSearchChange(next: string) {
    setSearchInput(next);
    if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      const trimmed = next.trim();
      if (onSearchParamChange) {
        onSearchParamChange(trimmed);
      } else {
        setInternalQuery(trimmed);
      }
    }, 200);
  }

  function handleStatusChange(next: DeviceStatusFilter) {
    if (onStatusParamChange) {
      onStatusParamChange(next);
    } else {
      setInternalStatus(next);
    }
  }

  async function handleConfirmRevoke() {
    if (!deviceToRevoke) return;
    const device = deviceToRevoke;
    setRevokingId(device.deviceId);
    try {
      const reason = mode === 'self' ? 'user_revoked_from_portal' : 'admin_revoked_from_console';
      await revokeBrokerDevice(device.deviceId, reason);
      setDeviceToRevoke(null);
      pushToast({
        variant: 'success',
        title:
          mode === 'self'
            ? `${td.toastRevokedTitle} ${device.deviceName}`
            : `Revoked ${device.deviceName}`,
        description:
          mode === 'self'
            ? td.toastRevokedDesc
            : `Stopped access for ${device.userEmail} on this workstation immediately.`,
      });
      setReloadTick((t) => t + 1);
      onDeviceRevoked?.();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: mode === 'self' ? td.toastRevokeFailed : 'Could not revoke device',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setRevokingId(null);
    }
  }

  const items = data?.items ?? [];
  const activeSelfCount = items.filter((d) => d.status === 'active').length;

  const revokeDialog = deviceToRevoke ? (
    <Dialog
      title={`Revoke ${deviceToRevoke.deviceName}?`}
      busy={revokingId === deviceToRevoke.deviceId}
      onClose={() => setDeviceToRevoke(null)}
      testId="revoke-device-dialog"
      footer={
        <>
          <button
            type="button"
            disabled={revokingId === deviceToRevoke.deviceId}
            onClick={() => setDeviceToRevoke(null)}
            className="ledger-btn-secondary"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid={
              mode === 'self'
                ? `confirm-revoke-device-${deviceToRevoke.deviceId}`
                : `admin-confirm-revoke-device-${deviceToRevoke.deviceId}`
            }
            disabled={revokingId === deviceToRevoke.deviceId}
            onClick={() => void handleConfirmRevoke()}
            className="ledger-btn-danger"
          >
            {revokingId === deviceToRevoke.deviceId ? 'Revoking…' : 'Revoke device'}
          </button>
        </>
      }
    >
      <p className="text-body text-mid">
        This immediately stops{' '}
        <strong className="font-semibold text-ink">{deviceToRevoke.deviceName}</strong> (
        <span className="font-mono-tabular text-ink">{deviceToRevoke.userEmail}</span>) from
        reaching the gateway. The user will need to enroll this workstation again to reconnect.
      </p>
    </Dialog>
  ) : null;

  // Self-service layout for Developer Portal ("My usage")
  if (mode === 'self') {
    return (
      <div data-testid="enrolled-devices-self-panel" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-body font-semibold text-ink">{td.title}</h3>
            <span
              data-testid="enrolled-devices-quota"
              className="rounded-full border border-line bg-well px-2.5 py-0.5 font-mono-tabular text-caption font-medium text-ink"
            >
              {activeSelfCount} / {maxDevicesPerUser} {td.quotaUnit}
            </span>
          </div>
          <button
            type="button"
            id="btn-refresh-my-devices"
            onClick={() => setReloadTick((t) => t + 1)}
            disabled={loading}
            className="ledger-btn-secondary h-8 px-2.5 text-small"
          >
            <RefreshCw
              className={`size-3.5 ${loading ? 'animate-spin' : ''}`}
              strokeWidth={1.75}
              aria-hidden="true"
            />
            {copy.common.refresh}
          </button>
        </div>

        {error ? (
          <LoadError
            what="Enrolled devices"
            detail={error}
            onRetry={() => setReloadTick((t) => t + 1)}
          />
        ) : items.length === 0 ? (
          <EmptyNote title={td.empty} />
        ) : (
          <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card">
            {items.map((dev) => {
              const isActive = dev.status === 'active';
              return (
                <div
                  key={dev.deviceId}
                  data-testid={`self-device-row-${dev.deviceId}`}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-mid">{renderOsIcon(dev.os, 'size-4')}</span>
                      <span className="text-body font-medium text-ink">{dev.deviceName}</span>
                      {!isActive ? <StatusTag label={copy.common.revoked} tone="blocked" /> : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-small text-muted">
                      <span>
                        {formatOsLabel(dev.os, dev.arch)}
                        {dev.clientVersion && dev.clientVersion !== 'unknown'
                          ? ` · v${dev.clientVersion}`
                          : ''}
                      </span>
                      <span
                        className="inline-flex items-center gap-1 font-mono-tabular"
                        title={dev.jwkThumbprint}
                      >
                        <KeyRound className="size-3 shrink-0" aria-hidden="true" />
                        {td.keyPrefix} {truncateThumbprint(dev.jwkThumbprint)}
                      </span>
                      <span className="inline-flex items-center gap-1 font-mono-tabular">
                        <Clock className="size-3 shrink-0" aria-hidden="true" />
                        {isActive
                          ? `${td.lastSeenPrefix} ${formatRelativeTime(dev.lastSeenAt)}`
                          : `${td.revokedPrefix} ${formatDateTime(dev.revokedAt)}`}
                      </span>
                    </div>
                  </div>

                  {isActive && canRevokeRole ? (
                    <button
                      type="button"
                      data-testid={`revoke-device-${dev.deviceId}`}
                      onClick={() => setDeviceToRevoke(dev)}
                      className="ledger-btn-secondary h-9 text-status-blocked"
                    >
                      <ShieldOff className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                      {td.btnRevoke}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
        {revokeDialog}
      </div>
    );
  }

  // Admin inventory table layout (scales cleanly to 1,000+ enrolled workstations)
  return (
    <div className="space-y-4" data-testid="enrolled-devices-admin-panel">
      {/* Search and filter bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-72">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              id="devices-search-input"
              data-testid="devices-search-input"
              aria-label="Search enrolled devices by person, device name, or platform"
              type="text"
              placeholder="Search person, device, platform…"
              value={searchInput}
              onChange={(e) => handleSearchChange(e.target.value)}
              className="preline-search-soft h-10 sm:h-9 pr-8 pl-8 text-small"
            />
            {searchInput ? (
              <button
                type="button"
                aria-label="Clear device search"
                onClick={() => handleSearchChange('')}
                className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <select
            id="devices-status-filter"
            data-testid="devices-status-filter"
            aria-label="Filter devices by status"
            value={statusFilter}
            onChange={(e) => handleStatusChange(e.target.value as DeviceStatusFilter)}
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            <option value="active">Active devices</option>
            <option value="revoked">Revoked devices</option>
            <option value="all">All statuses</option>
          </select>

          {query || statusFilter !== 'active' ? (
            <button
              type="button"
              onClick={() => {
                handleSearchChange('');
                handleStatusChange('active');
              }}
              className="ledger-btn-secondary h-10 sm:h-9 px-3 py-1"
            >
              Reset filters
            </button>
          ) : null}
        </div>

        <div className="flex items-center gap-3">
          {data ? (
            <span className="font-mono-tabular text-small text-muted">
              {data.total.toLocaleString('en-US')} {data.total === 1 ? 'device' : 'devices'}
            </span>
          ) : null}
          <button
            type="button"
            id="devices-refresh-btn"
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
      </div>

      {/* Table */}
      {error ? (
        <LoadError
          what="Enrolled devices"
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
          title={
            query || statusFilter !== 'active'
              ? 'No enrolled devices match these filters'
              : 'No enrolled workstations yet'
          }
          body="Workstations appear here once developers connect using the desktop installer or CLI login."
          action={
            query || statusFilter !== 'active' ? (
              <button
                type="button"
                onClick={() => {
                  handleSearchChange('');
                  handleStatusChange('all');
                }}
                className="ledger-btn-secondary"
              >
                Show all devices
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-card">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] border-collapse text-left text-body">
              <thead>
                <tr>
                  <th scope="col" className="ledger-th">Person</th>
                  <th scope="col" className="ledger-th">Workstation</th>
                  <th scope="col" className="ledger-th">Platform</th>
                  <th scope="col" className="ledger-th">Last seen</th>
                  <th scope="col" className="ledger-th text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.items.map((dev) => {
                  const isActive = dev.status === 'active';
                  return (
                    <tr
                      key={dev.deviceId}
                      data-testid={`device-row-${dev.deviceId}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="max-w-[240px] px-3.5 py-3">
                        <p className="font-medium text-ink">
                          {dev.userDisplayName || dev.userEmail}
                        </p>
                        <p
                          className="truncate text-small text-muted"
                          title={dev.userEmail}
                        >
                          {dev.userEmail}
                        </p>
                      </td>
                      <td className="max-w-[240px] px-3.5 py-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-ink">{dev.deviceName}</span>
                          {!isActive ? <StatusTag label="Revoked" tone="blocked" /> : null}
                        </div>
                        <p
                          title={dev.jwkThumbprint}
                          className="truncate font-mono-tabular text-caption text-muted"
                        >
                          Key {truncateThumbprint(dev.jwkThumbprint)}
                        </p>
                      </td>
                      <td className="px-3.5 py-3 text-small text-mid whitespace-nowrap">
                        <p className="text-ink">{formatOsLabel(dev.os, dev.arch)}</p>
                        <p className="font-mono-tabular text-caption text-muted">
                          {dev.clientVersion && dev.clientVersion !== 'unknown'
                            ? `v${dev.clientVersion}`
                            : 'Default client'}
                        </p>
                      </td>
                      <td className="px-3.5 py-3 font-mono-tabular text-small whitespace-nowrap">
                        {isActive ? (
                          <div>
                            <p className="text-ink">{formatRelativeTime(dev.lastSeenAt)}</p>
                            <p className="text-caption text-muted">
                              Enrolled {formatDateTime(dev.createdAt)}
                            </p>
                          </div>
                        ) : (
                          <div>
                            <p className="text-status-blocked">
                              Revoked {formatDateTime(dev.revokedAt)}
                            </p>
                            {dev.revokeReason ? (
                              <p className="text-caption text-muted">{dev.revokeReason}</p>
                            ) : null}
                          </div>
                        )}
                      </td>
                      <td className="px-3.5 py-3 text-right whitespace-nowrap">
                        {isActive && canRevokeRole ? (
                          <button
                            type="button"
                            data-testid={`admin-revoke-device-${dev.deviceId}`}
                            onClick={() => setDeviceToRevoke(dev)}
                            className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small text-status-blocked"
                          >
                            Revoke
                          </button>
                        ) : (
                          <span className="text-small text-muted">Revoked</span>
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
        </div>
      )}

      {revokeDialog}
    </div>
  );
}
