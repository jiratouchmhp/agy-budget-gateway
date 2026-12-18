import { useCallback, useEffect, useState } from 'react';
import type { EnrolledDevice, PaginatedDevicesResponse, UserRole } from '@agy/shared';
import {
  Clock,
  KeyRound,
  Laptop,
  LayoutGrid,
  List,
  Monitor,
  RefreshCw,
  Search,
  ShieldOff,
  Terminal,
} from 'lucide-react';
import { getBrokerDevices, revokeBrokerDevice } from '../api/client';
import { usePortalLocale } from '../i18n/portalCopy';
import { ErrorBanner, LoadingLedger } from './PageState';
import { PaginationBar } from './PaginationBar';
import { PrelineEmptyState } from './preline/PrelinePrimitives';
import { StatusTag } from './StatusTag';
import { useToast } from './ToastProvider';
import { formatDateTime, formatRelativeTime } from '../utils/format';

type DeviceStatusFilter = 'active' | 'revoked' | 'all';
type DeviceViewMode = 'cards' | 'table';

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

function renderOsIcon(os: string, className = 'h-4 w-4') {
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
  const [viewModeOverride, setViewModeOverride] = useState<DeviceViewMode | null>(null);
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
        title:
          mode === 'self'
            ? `${td.toastRevokedTitle} ${device.deviceName}`
            : `Revoked ${device.deviceName}`,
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
  const resolvedViewMode: DeviceViewMode =
    viewModeOverride ?? ((data?.total ?? 0) <= 12 ? 'cards' : 'table');

  // Preline Admin account-profile Sessions Cards layout for Developer Portal ("My Workspace")
  if (mode === 'self') {
    return (
      <div data-testid="enrolled-devices-self-panel" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Laptop className="h-4 w-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
            <h3 className="text-[13px] font-semibold text-ink">{td.title}</h3>
            <span
              data-testid="enrolled-devices-quota"
              className="rounded-full border border-line bg-well px-2 py-0.5 font-mono-tabular text-[11px] font-semibold text-ink"
            >
              {activeSelfCount} / {maxDevicesPerUser} {td.quotaUnit}
            </span>
          </div>
          <button
            type="button"
            id="btn-refresh-my-devices"
            onClick={() => void loadDevices()}
            disabled={loading}
            className="ledger-btn-secondary h-7 px-2.5 text-[11px]"
          >
            <RefreshCw
              className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`}
              strokeWidth={1.75}
              aria-hidden="true"
            />
            {copy.common.refresh}
          </button>
        </div>

        {error ? (
          <ErrorBanner message={error} onRetry={() => void loadDevices()} />
        ) : items.length === 0 ? (
          <div className="rounded-xl border border-line bg-paper px-4 py-5 text-center text-xs text-muted">
            {td.empty}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {items.map((dev) => {
              const isActive = dev.status === 'active';
              const isConfirming = confirmRevokeId === dev.deviceId;
              return (
                <article
                  key={dev.deviceId}
                  data-testid={`self-device-row-${dev.deviceId}`}
                  className="flex flex-col justify-between gap-3 rounded-xl border border-line bg-card p-4 shadow-2xs transition-colors hover:border-line-strong"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-start gap-3">
                      <span
                        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${
                          isActive
                            ? 'border-accent-border bg-accent-subtle text-plot'
                            : 'border-line bg-well text-muted'
                        }`}
                      >
                        {renderOsIcon(dev.os, 'h-4 w-4')}
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-[13px] font-semibold text-ink">
                            {dev.deviceName}
                          </span>
                          <StatusTag
                            label={isActive ? copy.common.active : copy.common.revoked}
                            tone={isActive ? 'healthy' : 'blocked'}
                            mono
                          />
                        </div>
                        <p className="mt-0.5 font-mono-tabular text-[11px] text-mid">
                          {formatOsLabel(dev.os, dev.arch)}
                          {dev.clientVersion && dev.clientVersion !== 'unknown'
                            ? ` · v${dev.clientVersion}`
                            : ''}
                        </p>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1 rounded-lg border border-line/80 bg-paper px-3 py-2 font-mono-tabular text-[11px] text-muted">
                    <div className="flex items-center gap-1.5 truncate" title={dev.jwkThumbprint}>
                      <KeyRound className="h-3 w-3 shrink-0 text-muted" aria-hidden="true" />
                      <span className="truncate">
                        {td.keyPrefix} {truncateThumbprint(dev.jwkThumbprint)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Clock className="h-3 w-3 shrink-0 text-muted" aria-hidden="true" />
                      <span className="truncate">
                        {isActive
                          ? `${td.lastSeenPrefix} ${formatRelativeTime(dev.lastSeenAt)}`
                          : `${td.revokedPrefix} ${formatDateTime(dev.revokedAt)}${dev.revokeReason ? ` (${dev.revokeReason})` : ''}`}
                      </span>
                    </div>
                  </div>

                  {isActive && canRevokeRole ? (
                    <div className="flex items-center justify-end gap-1.5 pt-0.5">
                      {isConfirming ? (
                        <>
                          <button
                            type="button"
                            data-testid={`confirm-revoke-device-${dev.deviceId}`}
                            disabled={revokingId === dev.deviceId}
                            onClick={() => void handleRevoke(dev)}
                            className="rounded-lg bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50 dark:bg-red-600 dark:hover:bg-red-500"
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
                        </>
                      ) : (
                        <button
                          type="button"
                          data-testid={`revoke-device-${dev.deviceId}`}
                          onClick={() => setConfirmRevokeId(dev.deviceId)}
                          className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1 text-[11px] font-medium text-status-blocked transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg"
                        >
                          <ShieldOff className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                          {td.btnRevoke}
                        </button>
                      )}
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // Admin inventory layout: Preline Active Sessions Cards (default when <= 12) + Server-Paginated Table (1,000+ fleets)
  return (
    <div className="space-y-4" data-testid="enrolled-devices-admin-panel">
      {/* Filter, Search & Cards/Table Switcher Bar */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-72">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              id="devices-search-input"
              data-testid="devices-search-input"
              aria-label="Search enrolled devices by user email, device name, OS, or key thumbprint"
              type="text"
              placeholder="Search user email, device name, OS, JKT…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="preline-search-soft h-9 pl-8.5 text-xs"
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
            <span className="rounded-full border border-line bg-well px-2.5 py-0.5 font-mono-tabular text-[11.5px] font-medium text-mid">
              {data.total.toLocaleString('en-US')} total
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          {/* Preline Cards / Table View Switcher */}
          <div
            role="group"
            aria-label="Device layout view"
            className="inline-flex h-9 items-center rounded-lg border border-line bg-well p-0.5"
          >
            <button
              type="button"
              id="devices-view-cards"
              data-testid="devices-view-cards"
              aria-label="Card view"
              aria-pressed={resolvedViewMode === 'cards'}
              onClick={() => setViewModeOverride('cards')}
              className={`inline-flex h-full items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors ${
                resolvedViewMode === 'cards'
                  ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                  : 'text-mid hover:text-ink'
              }`}
            >
              <LayoutGrid className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              <span>Cards</span>
            </button>
            <button
              type="button"
              id="devices-view-table"
              data-testid="devices-view-table"
              aria-label="Table view"
              aria-pressed={resolvedViewMode === 'table'}
              onClick={() => setViewModeOverride('table')}
              className={`inline-flex h-full items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors ${
                resolvedViewMode === 'table'
                  ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                  : 'text-mid hover:text-ink'
              }`}
            >
              <List className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              <span>Table</span>
            </button>
          </div>

          <button
            type="button"
            id="devices-refresh-btn"
            onClick={() => void loadDevices()}
            disabled={loading}
            className="ledger-btn-secondary h-9"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
              strokeWidth={1.75}
              aria-hidden="true"
            />
            Refresh
          </button>
        </div>
      </div>

      {/* Server-Paginated Device Inventory */}
      {error ? (
        <ErrorBanner message={error} onRetry={() => void loadDevices()} />
      ) : loading && !data ? (
        <LoadingLedger rows={6} />
      ) : !data || data.items.length === 0 ? (
        <div className="preline-card">
          <PrelineEmptyState
            title="No enrolled DPoP devices match the current filters"
            description="Workstations appear here automatically once users enroll via agy-connect login or seamless Partner Portal handoff."
          />
        </div>
      ) : resolvedViewMode === 'cards' ? (
        /* Preline Admin account-profile Active Sessions Cards View */
        <div className="space-y-4">
          <div
            data-testid="devices-cards-grid"
            className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3"
          >
            {data.items.map((dev) => {
              const isActive = dev.status === 'active';
              const isConfirming = confirmRevokeId === dev.deviceId;

              return (
                <article
                  key={dev.deviceId}
                  data-testid={`device-row-${dev.deviceId}`}
                  className="preline-card flex flex-col justify-between gap-4 p-4 transition-colors hover:border-line-strong"
                >
                  <div className="space-y-3">
                    {/* Card Header: OS Icon + Hostname + Status Pill */}
                    <div className="flex items-start justify-between gap-2.5">
                      <div className="flex min-w-0 items-start gap-3">
                        <span
                          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${
                            isActive
                              ? 'border-accent-border bg-accent-subtle text-plot'
                              : 'border-line bg-well text-muted'
                          }`}
                        >
                          {renderOsIcon(dev.os, 'h-4.5 w-4.5')}
                        </span>
                        <div className="min-w-0">
                          <h3
                            className="truncate text-[13.5px] font-semibold text-ink"
                            title={dev.deviceName}
                          >
                            {dev.deviceName}
                          </h3>
                          <p
                            className="truncate text-xs text-mid"
                            title={dev.userDisplayName || dev.userEmail}
                          >
                            {dev.userDisplayName || dev.userEmail}
                          </p>
                          <p
                            className="truncate font-mono-tabular text-[11px] text-muted"
                            title={dev.userEmail}
                          >
                            {dev.userEmail}
                          </p>
                        </div>
                      </div>
                      <StatusTag
                        label={isActive ? 'ACTIVE' : 'REVOKED'}
                        tone={isActive ? 'healthy' : 'blocked'}
                        mono
                      />
                    </div>

                    {/* Session Metadata Well */}
                    <div className="space-y-1.5 rounded-lg border border-line/80 bg-paper px-3 py-2.5 text-[11.5px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted">Platform</span>
                        <span className="truncate font-mono-tabular font-medium text-ink">
                          {formatOsLabel(dev.os, dev.arch)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted">Client</span>
                        <span className="truncate font-mono-tabular text-mid">
                          {dev.clientVersion && dev.clientVersion !== 'unknown'
                            ? `agy-connect v${dev.clientVersion}`
                            : 'agy-connect'}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted">JKT Thumbprint</span>
                        <span
                          title={dev.jwkThumbprint}
                          className="truncate font-mono-tabular text-[11px] text-ink"
                        >
                          {truncateThumbprint(dev.jwkThumbprint)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted">{isActive ? 'Last Seen' : 'Revoked'}</span>
                        {isActive ? (
                          <span
                            title={`Enrolled ${formatDateTime(dev.createdAt)}`}
                            className="truncate font-mono-tabular text-ink"
                          >
                            {formatRelativeTime(dev.lastSeenAt)}
                          </span>
                        ) : (
                          <span
                            title={dev.revokeReason ?? undefined}
                            className="truncate font-mono-tabular text-status-blocked"
                          >
                            {formatDateTime(dev.revokedAt)}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Card Footer: Enrolled Date + Revoke Action */}
                  <div className="flex items-center justify-between gap-2 border-t border-line pt-3">
                    <span className="truncate font-mono-tabular text-[10.5px] text-muted">
                      {isActive
                        ? `Enrolled ${formatDateTime(dev.createdAt)}`
                        : dev.revokeReason || 'Revoked'}
                    </span>

                    {isActive && canRevokeRole ? (
                      isConfirming ? (
                        <div className="inline-flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            data-testid={`admin-confirm-revoke-device-${dev.deviceId}`}
                            disabled={revokingId === dev.deviceId}
                            onClick={() => void handleRevoke(dev)}
                            className="rounded-lg bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50 dark:bg-red-600 dark:hover:bg-red-500"
                          >
                            {revokingId === dev.deviceId ? 'Revoking…' : 'Confirm'}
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
                          data-testid={`admin-revoke-device-${dev.deviceId}`}
                          onClick={() => setConfirmRevokeId(dev.deviceId)}
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1 text-[11px] font-medium text-status-blocked transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg"
                        >
                          <ShieldOff className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                          Revoke Device
                        </button>
                      )
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>

          {data.total > pageSize || page > 1 ? (
            <div className="preline-card overflow-hidden">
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
            </div>
          ) : null}
        </div>
      ) : (
        /* Server-Paginated Table View (scales cleanly to 1,000+ fleets) */
        <section className="preline-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] border-collapse text-left text-xs">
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
                      <td className="max-w-[210px] px-3.5 py-2.5">
                        <p className="truncate font-medium text-ink">
                          {dev.userDisplayName || dev.userEmail}
                        </p>
                        <p className="truncate font-mono-tabular text-[11px] text-muted">
                          {dev.userEmail}
                        </p>
                      </td>
                      <td className="max-w-[210px] px-3.5 py-2.5">
                        <p className="flex items-center gap-1.5 font-medium text-ink">
                          <span className="shrink-0 text-muted">
                            {renderOsIcon(dev.os, 'h-3.5 w-3.5')}
                          </span>
                          <span className="truncate">{dev.deviceName}</span>
                        </p>
                        <p
                          title={dev.jwkThumbprint}
                          className="truncate font-mono-tabular text-[10.5px] text-muted"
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
                                className="rounded-lg bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50 dark:bg-red-600 dark:hover:bg-red-500"
                              >
                                {revokingId === dev.deviceId ? 'Revoking…' : 'Confirm'}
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
                              data-testid={`admin-revoke-device-${dev.deviceId}`}
                              onClick={() => setConfirmRevokeId(dev.deviceId)}
                              className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1 text-[11px] font-medium text-status-blocked transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg"
                            >
                              <ShieldOff className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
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
