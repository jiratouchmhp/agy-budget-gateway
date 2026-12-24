import { useCallback, useEffect, useState } from 'react';
import { describeDeviceVersions, describeLastSeen, type EnrolledDevice, type PaginatedDevicesResponse, type UserRole } from '@agy/shared';
import { Clock, Package } from 'lucide-react';
import { getBrokerDevices } from '../../api/client';
import { Link, useRoute } from '../../router';
import { allowedViews } from '../../routes';
import { useSession } from '../../session';
import { PaginationBar } from '../PaginationBar';
import { useToast } from '../ToastProvider';
import { BarList } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { ColumnChart, GaugeChart, formatCount } from '../viz';
import { SystemsCard } from './SummaryCards';
import { FilterSelect, PersonCell, RefreshButton, SearchField, Toolbar, canRevokeForTargetRole, describeRevokeReason, useElevatedRoleLookup, useSearchBox } from './controls';
import { RevokeDeviceDialog, describeSystem, shortFingerprint, systemIcon } from './deviceParts';
import { useAccessSummary, type AccessSummaryState } from './useAccessSummary';
import { useWhen } from './useWhen';

type Status = 'active' | 'revoked' | 'all';
const STATUSES = [
  { value: 'active', label: 'Connected' },
  { value: 'revoked', label: 'Revoked' },
  { value: 'all', label: 'All statuses' },
] as const;

const SEEN = { day: 'Under a day', week: '1 to 7 days', month: '8 to 30 days', older: 'Longer' } as const;

const toStatus = (raw: string | undefined): Status => (raw === 'revoked' || raw === 'all' ? raw : 'active');

/** Versions and last use. Left out while no laptop is connected, so an empty page has one picture, not three. */
function DeviceCharts({ summary }: { summary: AccessSummaryState }) {
  const versions = summary.data?.devicesByVersion ?? [];
  const seen = summary.data?.devicesByLastSeen ?? [];
  const total = seen.reduce((n, s) => n + s.count, 0);
  if (summary.error || (summary.data && total === 0)) return null;
  const main = versions.find((v) => v.version) ?? versions[0];
  const mainPct = main && total > 0 ? Math.round((100 * main.count) / total) : 0;
  const others = versions.filter((v) => v !== main);
  const top = others.slice(0, 2);
  const rest = others.slice(2).reduce((n, v) => n + v.count, 0);
  return (
    <>
      <Card span={4} icon={Package} title="App versions" finding={describeDeviceVersions(versions)}>
        {!summary.data ? (
          <Skeleton className="h-[200px] w-full" />
        ) : (
          <>
            <GaugeChart
              label={`Laptops on version ${main?.version ?? ''}`}
              height={others.length > 0 ? 126 : 172}
              value={mainPct}
              color="var(--viz-1)"
              centre={
                <>
                  <b className="block text-title font-semibold text-secondary-ink">{mainPct}%</b>
                  <span className="text-caption text-muted">{main?.version ? `on ${main.version}` : 'did not report it'}</span>
                </>
              }
            />
            {others.length > 0 ? (
              <BarList
                className="mt-2"
                label="Laptops on other versions"
                items={[
                  ...top.map((v) => ({
                    id: v.version || 'unknown',
                    label: v.version ? `Version ${v.version}` : 'Version not reported',
                    value: v.count,
                    display: formatCount(v.count),
                    right: `${Math.round((100 * v.count) / total)}%`,
                    color: v.version ? undefined : 'var(--viz-0)',
                  })),
                  ...(rest > 0
                    ? [{ id: 'other', label: 'Other versions', value: rest, display: formatCount(rest), right: `${Math.round((100 * rest) / total)}%`, color: 'var(--viz-0)' }]
                    : []),
                ]}
                max={total}
              />
            ) : null}
          </>
        )}
      </Card>
      <Card span={4} wide icon={Clock} title="Last seen" finding={describeLastSeen(seen)}>
        {!summary.data ? (
          <Skeleton className="h-[200px] w-full" />
        ) : (
          <ColumnChart
            label="Laptops by when they were last seen"
            height={214}
            x={seen.map((s) => SEEN[s.lastSeen])}
            series={[{ id: 'devices', label: 'Laptops', values: seen.map((s) => s.count), color: 'var(--viz-1)' }]}
            format={formatCount}
            topLabels
            track
            hideAxis
          />
        )}
      </Card>
    </>
  );
}

export function AccessDevicesView() {
  const { route, setParams } = useRoute();
  const { role, access } = useSession();
  const { pushToast } = useToast();
  const when = useWhen();
  const summary = useAccessSummary();
  const status = toStatus(route.params.status);
  const query = (route.params.q ?? '').trim();

  const [data, setData] = useState<PaginatedDevicesResponse | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [place, setPlace] = useState({ page: 1, size: 25, of: '' });
  const [tick, setTick] = useState(0);
  const [toRevoke, setToRevoke] = useState<EnrolledDevice | null>(null);

  const [search, setSearch] = useSearchBox(query, (next) => setParams({ q: next || undefined }, { replace: true }));
  // A new search or status starts on the first page again.
  const filters = `${status}|${query}`;
  const page = place.of === filters ? place.page : 1;
  const filtered = Boolean(query) || status !== 'active';
  const elevatedRoles = useElevatedRoleLookup(role);

  useEffect(() => {
    const stop = new AbortController();
    setBusy(true);
    setError(null);
    getBrokerDevices({ status, search: query || undefined, page, pageSize: place.size }, { signal: stop.signal })
      .then(setData)
      .catch((err) => {
        if (!stop.signal.aborted) setError(err instanceof Error ? err.message : 'Unable to load laptops');
      })
      .finally(() => {
        if (!stop.signal.aborted) setBusy(false);
      });
    return () => stop.abort();
  }, [status, query, page, place.size, tick]);

  const reload = useCallback(() => {
    setTick((t) => t + 1);
    summary.reload();
  }, [summary.reload]);

  const showAll = () => {
    setSearch('');
    setParams({ q: undefined, status: 'all' }, { replace: true });
  };
  const nothingYet = !filtered && data?.total === 0;
  const canSeeInstallers = allowedViews('settings', access).some((v) => v.id === 'distribution');

  return (
    <div data-testid="access-devices-view">
      <Grid>
        {nothingYet ? null : (
          <>
            <SystemsCard summary={summary} title="Systems" height={172} />
            <DeviceCharts summary={summary} />
          </>
        )}

        <Card span={12} flush label="Laptops" testId="enrolled-devices-admin-panel">
          <Toolbar
            end={
              <>
                {data ? (
                  <span className="font-mono-tabular text-small text-muted">
                    {data.total.toLocaleString('en-US')} {data.total === 1 ? 'laptop' : 'laptops'}
                  </span>
                ) : null}
                <RefreshButton id="devices-refresh-btn" label="Refresh laptops" busy={busy} onClick={reload} />
              </>
            }
          >
            <SearchField
              id="devices-search-input"
              testId="devices-search-input"
              label="Search laptops by person, device name or system"
              placeholder="Search person, device, system"
              clearLabel="Clear device search"
              className="w-full sm:w-72"
              value={search}
              onChange={setSearch}
            />
            <FilterSelect
              id="devices-status-filter"
              testId="devices-status-filter"
              label="Filter laptops by status"
              value={status}
              onChange={(next) => setParams({ status: next === 'active' ? undefined : next }, { replace: true })}
              options={STATUSES}
            />
            {filtered ? (
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setParams({ q: undefined, status: undefined }, { replace: true });
                }}
                className="ledger-btn-secondary"
              >
                Reset filters
              </button>
            ) : null}
          </Toolbar>

          {error ? (
            <div className="px-[18px] pb-[18px]">
              <LoadError what="Laptops" detail={error} onRetry={reload} />
            </div>
          ) : !data ? (
            <div className="px-[18px] pb-[18px]" aria-busy="true">
              <Skeleton className="h-[420px] w-full" />
            </div>
          ) : data.items.length === 0 ? (
            <EmptyArt
              className="border-t border-line"
              scene={filtered ? 'search' : 'list'}
              title={filtered ? 'No laptops match these filters' : 'No laptops yet'}
              detail={filtered ? undefined : 'A laptop appears here after its owner signs in from the app.'}
              action={
                filtered ? (
                  <button type="button" onClick={showAll} className="ledger-btn-secondary">
                    Show all laptops
                  </button>
                ) : canSeeInstallers ? (
                  <Link to={{ page: 'settings', view: 'distribution' }} className="ledger-btn-secondary">
                    Get the installer
                  </Link>
                ) : undefined
              }
            />
          ) : (
            <Table
              bare
              label="Laptops"
              minWidth={820}
              footer={
                data.total > place.size || page > 1 ? (
                  <PaginationBar
                    page={data.page}
                    pageSize={data.pageSize}
                    total={data.total}
                    totalPages={data.totalPages}
                    itemLabel="laptops"
                    onPageChange={(next) => setPlace((p) => ({ ...p, page: next, of: filters }))}
                    onPageSizeChange={(size) => setPlace({ page: 1, size, of: filters })}
                  />
                ) : null
              }
            >
              <thead>
                <tr>
                  <Th>Person</Th>
                  <Th>Laptop</Th>
                  <Th>System</Th>
                  <Th>Last seen</Th>
                  <Th align="right">Action</Th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((dev) => {
                  const active = dev.status === 'active';
                  const targetRole =
                    (dev as EnrolledDevice & { userRole?: UserRole }).userRole ??
                    elevatedRoles.get(dev.userId);
                  const canRevokeRow = active && canRevokeForTargetRole(role, targetRole);
                  return (
                    <tr key={dev.deviceId} data-testid={`device-row-${dev.deviceId}`}>
                      <td className="max-w-[260px]">
                        <PersonCell name={dev.userDisplayName ?? ''} email={dev.userEmail} />
                      </td>
                      <td className="max-w-[260px]">
                        <p className="flex flex-wrap items-center gap-2 font-medium text-ink">
                          {dev.deviceName}
                          {active ? null : <Chip tone="bad">Revoked</Chip>}
                        </p>
                        <p title={dev.jwkThumbprint} className="truncate font-mono-tabular text-caption text-muted">
                          Key {shortFingerprint(dev.jwkThumbprint)}
                        </p>
                      </td>
                      <td className="whitespace-nowrap">
                        <span className="flex items-center gap-2.5">
                          <IconTile icon={systemIcon(dev.os)} tone="plain" size="sm" />
                          <span>
                            <span className="block text-ink">{describeSystem(dev.os, dev.arch)}</span>
                            <span className="block text-caption text-muted">
                              {dev.clientVersion && dev.clientVersion !== 'unknown' ? `Version ${dev.clientVersion}` : 'Version not reported'}
                            </span>
                          </span>
                        </span>
                      </td>
                      <td className="whitespace-nowrap">
                        {active ? (
                          <>
                            <p className="text-ink">{when.ago(dev.lastSeenAt)}</p>
                            <p className="text-caption text-muted">Since {when.day(dev.createdAt)}</p>
                          </>
                        ) : (
                          <>
                            <p className="text-ink">Revoked {when.time(dev.revokedAt)}</p>
                            {dev.revokeReason ? <p className="text-caption text-muted">{describeRevokeReason(dev.revokeReason)}</p> : null}
                          </>
                        )}
                      </td>
                      <td className="text-right whitespace-nowrap">
                        {canRevokeRow ? (
                          <button
                            type="button"
                            data-testid={`admin-revoke-device-${dev.deviceId}`}
                            onClick={() => setToRevoke(dev)}
                            className="ledger-btn-secondary ledger-btn-sm text-status-blocked"
                          >
                            Revoke
                          </button>
                        ) : (
                          <span className="text-muted">–</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Card>
      </Grid>

      {toRevoke ? (
        <RevokeDeviceDialog
          device={toRevoke}
          reason="admin_revoked_from_console"
          confirmTestId={`admin-confirm-revoke-device-${toRevoke.deviceId}`}
          onClose={() => setToRevoke(null)}
          onRevoked={(device) => {
            pushToast({ variant: 'success', title: `Revoked ${device.deviceName}`, description: `${device.userEmail} can no longer use it.` });
            reload();
          }}
          onFailed={(message) => pushToast({ variant: 'error', title: 'Could not revoke the laptop', description: message })}
        />
      ) : null}
    </div>
  );
}
