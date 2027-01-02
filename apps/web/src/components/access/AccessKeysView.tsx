import { useCallback, useEffect, useState } from 'react';
import type { AdminKeyRecord, PaginatedKeysResponse, UserRole } from '@agy/shared';
import { KeyRound, ShieldOff } from 'lucide-react';
import { getAdminKeys, revokeAdminKey } from '../../api/client';
import { Link, useRoute } from '../../router';
import { allowedViews, canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { PaginationBar } from '../PaginationBar';
import { useToast } from '../ToastProvider';
import { Legend } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { DonutChart, formatCount } from '../viz';
import { KeyExpiryCard } from './SummaryCards';
import {
  FilterSelect,
  PersonCell,
  RefreshButton,
  SearchField,
  Toolbar,
  canRevokeForTargetRole,
  daysTone,
  describeRevokeReason,
  useElevatedRoleLookup,
  useSearchBox,
} from './controls';
import { useAccessSummary } from './useAccessSummary';
import { useWhen } from './useWhen';

const STATUSES = [
  { value: 'active', label: 'Active' },
  { value: 'expiring_soon', label: 'Expiring in 7 days' },
  { value: 'expired', label: 'Expired' },
  { value: 'revoked', label: 'Revoked' },
  { value: 'all', label: 'All statuses' },
] as const;
const TYPES = [
  { value: 'all', label: 'All key types' },
  { value: 'phase1_portal', label: 'Personal keys' },
  { value: 'phase2_broker', label: 'Device-issued keys' },
] as const;

type Status = (typeof STATUSES)[number]['value'];
type KeyType = (typeof TYPES)[number]['value'];

const pick = <T extends string>(options: ReadonlyArray<{ value: T }>, raw: string | undefined, fallback: T): T =>
  options.find((o) => o.value === raw)?.value ?? fallback;

const KEY_TYPES: Record<string, string> = {
  phase1_portal: 'Personal key',
  phase2_broker: 'Device-issued key',
  mtls_cert: 'Device certificate',
};

function KeyMixCard({ summary }: { summary: PaginatedKeysResponse['summary'] | undefined }) {
  const active = summary?.activeCount ?? 0;
  const personal = summary?.phase1ActiveCount ?? 0;
  const local = summary?.phase2ActiveCount ?? 0;
  const parts = [
    { id: 'personal', label: 'Personal keys', value: personal, color: 'var(--viz-1)' },
    { id: 'local', label: 'Device-issued keys', value: local, color: 'var(--viz-2)' },
    { id: 'other', label: 'Other', value: Math.max(0, active - personal - local), color: 'var(--viz-0)' },
  ].filter((p) => p.value > 0);
  const soon = summary?.expiringWithin7dCount ?? 0;
  const revoked = summary?.revokedCount ?? 0;
  return (
    <Card
      span={4}
      icon={KeyRound}
      title="Active keys"
      finding={soon > 0 ? `**${soon.toLocaleString('en-US')}** expiring within 7 days.` : null}
      info="Static API keys for environments that cannot use interactive device authentication. Revoking a key takes effect immediately."
      testId="access-key-mix-card"
    >
      {!summary ? (
        <Skeleton className="h-[240px] w-full" />
      ) : active === 0 ? (
        <EmptyArt size="sm" scene="list" title="No active keys" />
      ) : (
        <>
          <DonutChart
            label="Active keys by type"
            height={184}
            format={formatCount}
            parts={parts.map((p) => ({ ...p, display: formatCount(p.value) }))}
            centre={
              <>
                <b className="block text-title font-semibold text-secondary-ink">{formatCount(active)}</b>
                <span className="text-caption text-muted">{active === 1 ? 'key' : 'keys'}</span>
              </>
            }
          />
          <Legend className="mt-3" items={parts.map((p) => ({ label: p.label, color: p.color, display: formatCount(p.value) }))} />
        </>
      )}
      {revoked > 0 ? <p className="mt-2 text-small text-muted">{revoked.toLocaleString('en-US')} revoked so far</p> : null}
    </Card>
  );
}

export function AccessKeysView() {
  const { route, setParams } = useRoute();
  const { role, access } = useSession();
  const { pushToast } = useToast();
  const when = useWhen();
  const summary = useAccessSummary();
  const canSeeDevices = allowedViews('access', access).some((v) => v.id === 'devices');
  const canSeeWorkstations =
    canOpenPage('settings', access) && allowedViews('settings', access).some((v) => v.id === 'workstations');

  const query = route.params.q ?? '';
  const status: Status = pick(STATUSES, route.params.status, 'active');
  const type: KeyType = pick(TYPES, route.params.source, 'all');
  const filters = `${status}|${type}|${query}`;
  const filtered = Boolean(query || status !== 'active' || type !== 'all');

  const [place, setPlace] = useState({ page: 1, size: 25, of: '' });
  const page = place.of === filters ? place.page : 1;
  const [tick, setTick] = useState(0);
  const [data, setData] = useState<PaginatedKeysResponse | null>(null);
  const needsElevatedRoleLookup = Boolean(
    data?.items.some((item) => {
      if (item.status !== 'active' && item.status !== 'expiring_soon') return false;
      const withRole = item as AdminKeyRecord & { targetUserRole?: UserRole | null; userRole?: UserRole | null };
      return !withRole.targetUserRole && !withRole.userRole;
    }),
  );
  const elevatedRoles = useElevatedRoleLookup(role, needsElevatedRoleLookup);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toRevoke, setToRevoke] = useState<AdminKeyRecord | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [search, setSearch] = useSearchBox(query, (next) => setParams({ q: next || undefined }, { replace: true }));

  useEffect(() => {
    let current = true;
    setBusy(true);
    setError(null);
    getAdminKeys({ status, authPhase: type, search: query || undefined, page, pageSize: place.size })
      .then((res) => current && setData(res))
      .catch((err) => current && setError(err instanceof Error ? err.message : 'Unable to load keys.'))
      .finally(() => current && setBusy(false));
    return () => {
      current = false;
    };
  }, [status, type, query, page, place.size, tick]);

  const reload = useCallback(() => {
    setTick((t) => t + 1);
    summary.reload();
  }, [summary.reload]);

  function showOnly(nextStatus: Status | undefined) {
    setSearch('');
    setParams({ q: undefined, status: nextStatus, source: undefined }, { replace: true });
  }

  async function revoke() {
    if (!toRevoke) return;
    const key = toRevoke;
    setRevoking(true);
    try {
      await revokeAdminKey(key.keyId, 'admin_console_single_key_revocation');
      setToRevoke(null);
      pushToast({ variant: 'success', title: `Revoked key ${key.keyPrefix}`, description: `${key.userEmail} can no longer use it.` });
      reload();
    } catch (err) {
      pushToast({ variant: 'error', title: 'Could not revoke key', description: err instanceof Error ? err.message : 'Try again in a moment.' });
    } finally {
      setRevoking(false);
    }
  }

  const s = data?.summary;
  const never = Boolean(s) && !filtered && s!.activeCount === 0 && s!.revokedCount === 0;

  return (
    <div data-testid="active-keys-page">
      <Grid>
        {never ? null : (
          <>
            <KeyExpiryCard summary={summary} span={8} title="Key expiration schedule" height={236} withTable />
            <KeyMixCard summary={s} />
          </>
        )}

        <Card span={12} flush label="Keys">
          <Toolbar end={<RefreshButton id="keys-refresh-btn" label="Refresh keys" busy={busy} onClick={reload} />}>
            <SearchField
              id="keys-search-input"
              testId="keys-search-input"
              label="Search keys by user, email, alias, or key prefix"
              placeholder="Search user, alias, key prefix"
              clearLabel="Clear key search"
              value={search}
              onChange={setSearch}
            />
            <FilterSelect
              id="keys-status-filter"
              label="Filter keys by status"
              value={status}
              onChange={(next) => setParams({ status: next === 'active' ? undefined : next }, { replace: true })}
              options={STATUSES}
            />
            <FilterSelect
              id="keys-phase-filter"
              label="Filter keys by type"
              value={type}
              onChange={(next) => setParams({ source: next === 'all' ? undefined : next }, { replace: true })}
              options={TYPES}
            />
            {filtered ? (
              <button type="button" onClick={() => showOnly(undefined)} className="ledger-btn-secondary">
                Reset filters
              </button>
            ) : null}
          </Toolbar>

          {error ? (
            <div className="px-[18px] pb-[18px]">
              <LoadError what="Keys" detail={error} onRetry={reload} />
            </div>
          ) : !data ? (
            <div className="px-[18px] pb-[18px]" aria-busy="true">
              <Skeleton className="h-[420px] w-full" />
            </div>
          ) : data.items.length === 0 ? (
            <EmptyArt
              className="border-t border-line"
              scene={filtered ? 'search' : 'done'}
              title={filtered ? 'No keys match these filters' : 'No active keys'}
              detail={
                filtered
                  ? undefined
                  : 'Zero static keys is the recommended secure posture. Enrolled devices authenticate automatically with short-lived tokens instead of long-lived keys.'
              }
              action={
                filtered ? (
                  <button type="button" onClick={() => showOnly('all')} className="ledger-btn-secondary">
                    Show all keys
                  </button>
                ) : canSeeDevices || canSeeWorkstations ? (
                  <>
                    {canSeeDevices ? (
                      <Link
                        to={{ page: 'access', view: 'devices' }}
                        data-testid="btn-keys-empty-devices"
                        className="ledger-btn-secondary"
                      >
                        View enrolled devices
                      </Link>
                    ) : null}
                    {canSeeWorkstations ? (
                      <Link
                        to={{ page: 'settings', view: 'workstations' }}
                        data-testid="btn-keys-empty-workstations"
                        className="ledger-btn-secondary"
                      >
                        Workstation auth settings
                      </Link>
                    ) : null}
                  </>
                ) : undefined
              }
            />
          ) : (
            <Table
              bare
              label="Keys"
              minWidth={860}
              footer={
                data.total > place.size || page > 1 ? (
                  <PaginationBar
                    page={data.page}
                    pageSize={data.pageSize}
                    total={data.total}
                    totalPages={data.totalPages}
                    itemLabel="keys"
                    onPageChange={(next) => setPlace((p) => ({ ...p, page: next, of: filters }))}
                    onPageSizeChange={(size) => setPlace({ page: 1, size, of: filters })}
                  />
                ) : null
              }
            >
              <thead>
                <tr>
                  <Th>User</Th>
                  <Th>Business unit and team</Th>
                  <Th>Key</Th>
                  <Th>Type</Th>
                  <Th>Expires</Th>
                  <Th align="right">Action</Th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((item) => {
                  const itemWithRole = item as AdminKeyRecord & {
                    targetUserRole?: UserRole | null;
                    userRole?: UserRole | null;
                  };
                  const targetRole =
                    itemWithRole.targetUserRole ??
                    itemWithRole.userRole ??
                    elevatedRoles.get(item.userId);
                  const canRevokeRow =
                    (item.status === 'active' || item.status === 'expiring_soon') &&
                    canRevokeForTargetRole(role, targetRole);
                  return (
                  <tr key={item.keyId} data-testid={`key-row-${item.keyId}`}>
                    <td className="max-w-[240px]">
                      <PersonCell name={item.userDisplayName} email={item.userEmail} />
                    </td>
                    <td className="max-w-[200px]">
                      <p className="text-ink">{item.teamName}</p>
                      <p className="text-caption text-muted">{item.buName}</p>
                    </td>
                    <td className="max-w-[220px]">
                      <p className="font-code font-medium text-ink">{item.keyPrefix}</p>
                      <p className="truncate text-caption text-muted" title={item.keyAlias}>
                        {item.keyAlias}
                      </p>
                    </td>
                    <td className="whitespace-nowrap text-mid">{KEY_TYPES[item.authPhase] ?? item.authPhase}</td>
                    <td className="whitespace-nowrap">
                      {item.revokedAt ? (
                        <>
                          <Chip tone="bad">Revoked</Chip>
                          <p className="mt-0.5 text-caption text-muted">
                            {when.day(item.revokedAt)}
                            {item.revokedReason ? `, ${describeRevokeReason(item.revokedReason).toLowerCase()}` : ''}
                          </p>
                        </>
                      ) : (
                        <>
                          {item.status === 'expired' ? (
                            <Chip>Expired</Chip>
                          ) : item.daysRemaining === null ? (
                            <Chip>No expiration</Chip>
                          ) : (
                            <Chip tone={daysTone(item.daysRemaining)}>
                              {item.daysRemaining === 0 ? 'Today' : `${item.daysRemaining} ${item.daysRemaining === 1 ? 'day' : 'days'} left`}
                            </Chip>
                          )}
                          <p className="mt-0.5 text-caption text-muted">{when.time(item.expiresAt)}</p>
                        </>
                      )}
                    </td>
                    <td className="text-right whitespace-nowrap">
                      {canRevokeRow ? (
                        <button
                          type="button"
                          data-testid={`revoke-key-${item.keyId}`}
                          onClick={() => setToRevoke(item)}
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
        <Dialog
          title={`Revoke key ${toRevoke.keyPrefix}?`}
          icon={ShieldOff}
          tone="bad"
          busy={revoking}
          onClose={() => setToRevoke(null)}
          testId="revoke-key-dialog"
          footer={
            <>
              <button type="button" disabled={revoking} onClick={() => setToRevoke(null)} className="ledger-btn-secondary">
                Cancel
              </button>
              <button
                type="button"
                data-testid={`confirm-revoke-key-${toRevoke.keyId}`}
                disabled={revoking}
                onClick={() => void revoke()}
                className="ledger-btn-danger"
              >
                {revoking ? 'Revoking…' : 'Revoke key'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            Any client that <strong className="font-semibold text-ink">{toRevoke.userDisplayName}</strong> authenticates with this
            key ({toRevoke.keyAlias}) will lose access immediately.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
