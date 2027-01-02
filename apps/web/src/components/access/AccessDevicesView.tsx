import { useCallback, useEffect, useState } from 'react';
import {
  describeDeviceVersions,
  describeLastSeen,
  type EnrolledDevice,
  type PaginatedDevicesResponse,
  type PrimaryDistributionChannel,
  type UserRole,
} from '@agy/shared';
import { Check, ChevronDown, Clock, Copy, KeyRound, Laptop, Package, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { getBrokerDevices } from '../../api/client';
import { Link, useRoute } from '../../router';
import { allowedViews, canOpenPage, type RouteInput } from '../../routes';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { pluralize } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { useToast } from '../ToastProvider';
import { BarList } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { ColumnChart, GaugeChart, formatCount } from '../viz';
import { AccessKeysView } from './AccessKeysView';
import { SystemsCard } from './SummaryCards';
import { FilterSelect, FoldCard, PersonCell, RefreshButton, SearchField, Toolbar, canRevokeForTargetRole, describeRevokeReason, useElevatedRoleLookup, useSearchBox } from './controls';
import { RevokeDeviceDialog, describeSystem, shortFingerprint, systemIcon } from './deviceParts';
import { useAccessSummary, type AccessSummaryState } from './useAccessSummary';
import { useWhen } from './useWhen';

const CONNECT_IDE_ROUTE: RouteInput = {
  page: 'connect',
  params: { connect: 'ide' },
};

export function formatPrimaryChannelLabel(_channel?: PrimaryDistributionChannel): string {
  return 'IDE extension';
}

function OnboardingSteps() {
  const steps = [
    {
      step: '1',
      title: 'Share /connect',
      detail: 'Send team members the Connect tools link so they sign in with their account.',
    },
    {
      step: '2',
      title: 'Users install the pre-configured .vsix extension',
      detail: 'Host pinning, portal URLs, and automatic in-IDE updates are built in with zero manual setup.',
    },
    {
      step: '3',
      title: 'Devices appear here automatically',
      detail: 'View operating system, extension version, last activity, and revoke access anytime.',
    },
  ];
  return (
    <ol className="grid gap-3 md:grid-cols-3">
      {steps.map((item) => (
        <li
          key={item.step}
          className="flex items-start gap-2.5 rounded-xl border border-line bg-paper p-3"
        >
          <span
            aria-hidden="true"
            className="grid size-6 shrink-0 place-items-center rounded-full bg-accent-subtle font-mono-tabular text-caption font-semibold text-plot"
          >
            {item.step}
          </span>
          <div className="min-w-0">
            <p className="text-small font-semibold text-secondary-ink">{item.title}</p>
            <p className="mt-0.5 text-caption text-mid">{item.detail}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}

export function DeviceOnboardingCard({
  empty,
  channel,
  canSeeInstallers,
  canEditInstallers = true,
  copied,
  onCopySetupLink,
}: {
  empty: boolean;
  channel: PrimaryDistributionChannel | undefined;
  canSeeInstallers: boolean;
  canEditInstallers?: boolean;
  copied: boolean;
  onCopySetupLink: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const channelLabel = formatPrimaryChannelLabel(channel);
  const CopyIcon = copied ? Check : Copy;
  const installersLabel = canEditInstallers ? 'Configure extension & MDM' : 'View extension & MDM kits';
  const compactInstallersLabel = canEditInstallers ? 'Configure extension' : 'View extension & MDM kits';

  if (empty) {
    return (
      <Card
        span={12}
        icon={Laptop}
        tone="blue"
        title="User device onboarding"
        finding="Connect your editor or share the setup link so users can enroll their devices."
        testId="access-devices-onboarding-card"
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <Chip tone="blue">{channelLabel}</Chip>
            <Chip tone="good" icon={ShieldCheck}>
              Short-lived device tokens
            </Chip>
          </div>
        }
      >
        <OnboardingSteps />
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-line pt-3.5">
          <Link
            to={CONNECT_IDE_ROUTE}
            data-testid="btn-devices-connect-this"
            className="ledger-btn-primary"
          >
            <Laptop className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            Connect this device
          </Link>
          <button
            type="button"
            data-testid="btn-devices-copy-setup-link"
            onClick={onCopySetupLink}
            className="ledger-btn-secondary"
          >
            <CopyIcon className={cn('size-3.5', copied && 'text-good')} strokeWidth={1.75} aria-hidden="true" />
            {copied ? 'Setup link copied' : 'Copy user setup link'}
          </button>
          {canSeeInstallers ? (
            <Link
              to={{ page: 'settings', view: 'workstations' }}
              data-testid="btn-devices-configure-installers"
              className="ledger-btn-secondary"
            >
              <SlidersHorizontal className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              {installersLabel}
            </Link>
          ) : null}
        </div>
      </Card>
    );
  }

  return (
    <Card span={12} flush label="User device onboarding" testId="access-devices-onboarding-card">
      <div className="flex flex-wrap items-center justify-between gap-3 px-[18px] py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <IconTile icon={Laptop} tone="blue" size="sm" />
          <span className="text-small font-semibold text-secondary-ink">User device onboarding</span>
          <Chip tone="blue">{channelLabel}</Chip>
          <Chip tone="good" icon={ShieldCheck}>
            Short-lived device tokens
          </Chip>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="btn-devices-copy-setup-link"
            onClick={onCopySetupLink}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            <CopyIcon className={cn('size-3.5', copied && 'text-good')} strokeWidth={1.75} aria-hidden="true" />
            {copied ? 'Copied' : 'Copy user setup link'}
          </button>
          {canSeeInstallers ? (
            <Link
              to={{ page: 'settings', view: 'workstations' }}
              data-testid="btn-devices-configure-installers"
              className="ledger-btn-secondary ledger-btn-sm"
            >
              {compactInstallersLabel}
            </Link>
          ) : null}
          <button
            type="button"
            data-testid="btn-devices-onboarding-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            Setup steps
            <ChevronDown
              className={cn('size-3.5 transition-transform duration-200', expanded && 'rotate-180')}
              strokeWidth={1.75}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>
      {expanded ? (
        <div className="anim-fade space-y-3 border-t border-line bg-paper/50 px-[18px] py-3.5">
          <OnboardingSteps />
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to={CONNECT_IDE_ROUTE}
              data-testid="btn-devices-connect-this"
              className="ledger-btn-primary ledger-btn-sm"
            >
              <Laptop className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Connect this device
            </Link>
          </div>
        </div>
      ) : null}
    </Card>
  );
}

type Status = 'active' | 'revoked' | 'all';
const STATUSES = [
  { value: 'active', label: 'Connected' },
  { value: 'revoked', label: 'Revoked' },
  { value: 'all', label: 'All statuses' },
] as const;

const SEEN = { day: '< 24 hours', week: '1–7 days', month: '8–30 days', older: 'Over 30 days' } as const;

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
              label={`Devices on version ${main?.version ?? ''}`}
              height={others.length > 0 ? 126 : 172}
              value={mainPct}
              color="var(--viz-1)"
              centre={
                <>
                  <b className="block text-title font-semibold text-secondary-ink">{mainPct}%</b>
                  <span className="text-caption text-muted">{main?.version ? `on ${main.version}` : 'version unreported'}</span>
                </>
              }
            />
            {others.length > 0 ? (
              <BarList
                className="mt-2"
                label="Devices on other versions"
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
            label="Devices by last activity"
            height={214}
            x={seen.map((s) => SEEN[s.lastSeen])}
            series={[{ id: 'devices', label: 'Devices', values: seen.map((s) => s.count), color: 'var(--viz-1)' }]}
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
  const { role, can, access, capabilities } = useSession();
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
  const [setupLinkCopied, setSetupLinkCopied] = useState(false);

  const activeStaticKeys = access.activePhase1KeyCount ?? capabilities.activePhase1KeyCount ?? 0;
  const legacyStaticKeysAllowed = Boolean(access.allowPhase1StaticKeys || capabilities.allowPhase1StaticKeys);
  const showLegacyKeysRemediation = legacyStaticKeysAllowed || activeStaticKeys > 0;
  const [legacyKeysOpen, setLegacyKeysOpen] = useState(activeStaticKeys > 0);

  const [search, setSearch] = useSearchBox(query, (next) => setParams({ q: next || undefined }, { replace: true }));
  // A new search or status starts on the first page again.
  const filters = `${status}|${query}`;
  const page = place.of === filters ? place.page : 1;
  const filtered = Boolean(query) || status !== 'active';
  const needsElevatedRoleLookup = Boolean(
    data?.items.some((dev) => {
      if (dev.status !== 'active') return false;
      const withRole = dev as EnrolledDevice & { targetUserRole?: UserRole | null; userRole?: UserRole | null };
      return !withRole.targetUserRole && !withRole.userRole;
    }),
  );
  const elevatedRoles = useElevatedRoleLookup(role, needsElevatedRoleLookup);

  useEffect(() => {
    if (!setupLinkCopied) return;
    const timer = window.setTimeout(() => setSetupLinkCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [setupLinkCopied]);

  const handleCopySetupLink = useCallback(() => {
    const setupUrl = `${window.location.origin}/connect?connect=ide`;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(setupUrl).then(
        () => {
          setSetupLinkCopied(true);
          pushToast({
            variant: 'success',
            title: 'User setup link copied',
            description: setupUrl,
          });
        },
        () => {
          pushToast({
            variant: 'warning',
            title: 'Copy link manually',
            description: setupUrl,
          });
        },
      );
      return;
    }
    pushToast({
      variant: 'info',
      title: 'User setup link',
      description: setupUrl,
    });
  }, [pushToast]);

  useEffect(() => {
    const stop = new AbortController();
    setBusy(true);
    setError(null);
    getBrokerDevices({ status, search: query || undefined, page, pageSize: place.size }, { signal: stop.signal })
      .then(setData)
      .catch((err) => {
        if (!stop.signal.aborted) setError(err instanceof Error ? err.message : 'Unable to load devices.');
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
  const canSeeInstallers =
    canOpenPage('settings', access) && allowedViews('settings', access).some((v) => v.id === 'workstations');
  const canEditInstallers =
    can.canManageSettingsAndGuardrails || (!role && capabilities.authMode === 'dev_open');

  return (
    <div data-testid="access-devices-view">
      <Grid>
        <DeviceOnboardingCard
          empty={nothingYet}
          channel={capabilities.primaryDistributionChannel}
          canSeeInstallers={canSeeInstallers}
          canEditInstallers={canEditInstallers}
          copied={setupLinkCopied}
          onCopySetupLink={handleCopySetupLink}
        />

        {nothingYet ? null : (
          <>
            <SystemsCard summary={summary} title="Systems" height={172} />
            <DeviceCharts summary={summary} />
          </>
        )}

        <Card span={12} flush label="Devices" testId="enrolled-devices-admin-panel">
          <Toolbar
            end={
              <>
                {data ? (
                  <span className="font-mono-tabular text-small text-muted">
                    {data.total.toLocaleString('en-US')} {data.total === 1 ? 'device' : 'devices'}
                  </span>
                ) : null}
                <RefreshButton id="devices-refresh-btn" label="Refresh devices" busy={busy} onClick={reload} />
              </>
            }
          >
            <SearchField
              id="devices-search-input"
              testId="devices-search-input"
              label="Search devices by user, device name, or system"
              placeholder="Search user, device, system"
              clearLabel="Clear device search"
              className="w-full sm:w-72"
              value={search}
              onChange={setSearch}
            />
            <FilterSelect
              id="devices-status-filter"
              testId="devices-status-filter"
              label="Filter devices by status"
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
              <LoadError what="Devices" detail={error} onRetry={reload} />
            </div>
          ) : !data ? (
            <div className="px-[18px] pb-[18px]" aria-busy="true">
              <Skeleton className="h-[420px] w-full" />
            </div>
          ) : data.items.length === 0 ? (
            <EmptyArt
              className="border-t border-line"
              scene={filtered ? 'search' : 'list'}
              title={filtered ? 'No devices match these filters' : 'No devices enrolled'}
              detail={
                filtered
                  ? undefined
                  : 'Devices appear here automatically once users install the pre-configured .vsix extension and sign in from Connect tools.'
              }
              action={
                filtered ? (
                  <button type="button" onClick={showAll} className="ledger-btn-secondary">
                    Show all devices
                  </button>
                ) : (
                  <>
                    <Link
                      to={CONNECT_IDE_ROUTE}
                      data-testid="btn-devices-empty-connect"
                      className="ledger-btn-secondary"
                    >
                      Connect this device
                    </Link>
                    {canSeeInstallers ? (
                      <Link
                        to={{ page: 'settings', view: 'workstations' }}
                        data-testid="btn-devices-empty-installers"
                        className="ledger-btn-secondary"
                      >
                        {canEditInstallers ? 'Configure extension' : 'View extension & MDM kits'}
                      </Link>
                    ) : null}
                  </>
                )
              }
            />
          ) : (
            <Table
              bare
              label="Devices"
              minWidth={820}
              footer={
                data.total > place.size || page > 1 ? (
                  <PaginationBar
                    page={data.page}
                    pageSize={data.pageSize}
                    total={data.total}
                    totalPages={data.totalPages}
                    itemLabel="devices"
                    onPageChange={(next) => setPlace((p) => ({ ...p, page: next, of: filters }))}
                    onPageSizeChange={(size) => setPlace({ page: 1, size, of: filters })}
                  />
                ) : null
              }
            >
              <thead>
                <tr>
                  <Th>User</Th>
                  <Th>Device</Th>
                  <Th>System</Th>
                  <Th>Last seen</Th>
                  <Th align="right">Action</Th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((dev) => {
                  const active = dev.status === 'active';
                  const devWithRole = dev as EnrolledDevice & {
                    targetUserRole?: UserRole | null;
                    userRole?: UserRole | null;
                  };
                  const targetRole =
                    devWithRole.targetUserRole ??
                    devWithRole.userRole ??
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

        {showLegacyKeysRemediation ? (
          <FoldCard
            icon={KeyRound}
            tone="bad"
            title="Legacy static API keys remediation"
            finding={
              activeStaticKeys > 0
                ? `**${pluralize(activeStaticKeys, 'active static key')}** still need revocation before retiring static key access.`
                : 'Legacy static key issuance is still enabled. Disable it permanently in Workstation settings.'
            }
            badge={
              <Chip tone="bad">
                {activeStaticKeys > 0 ? `${activeStaticKeys.toLocaleString('en-US')} active` : 'Action needed'}
              </Chip>
            }
            open={legacyKeysOpen}
            onToggle={setLegacyKeysOpen}
            testId="devices-legacy-keys-remediation"
          >
            <div className="space-y-4">
              {canSeeInstallers ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-blocked-border bg-bad-soft/40 px-3.5 py-2.5 text-small text-ink">
                  <p className="min-w-0 flex-1 text-mid">
                    Revoke individual legacy keys below, or disable static key issuance permanently under Workstation security settings.
                  </p>
                  <Link
                    to={{ page: 'settings', view: 'workstations' }}
                    data-testid="btn-devices-legacy-keys-settings"
                    className="ledger-btn-secondary ledger-btn-sm shrink-0"
                  >
                    {canEditInstallers ? 'Disable in settings' : 'View workstation settings'}
                  </Link>
                </div>
              ) : null}
              <AccessKeysView />
            </div>
          </FoldCard>
        ) : null}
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
          onFailed={(message) => pushToast({ variant: 'error', title: 'Could not revoke device', description: message })}
        />
      ) : null}
    </div>
  );
}
