import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { describeTokenExpiry, type AdminApiToken, type AdminApiTokenStatus } from '@agy/shared';
import { Activity, Check, Clock, Copy, KeyRound, ShieldAlert, ShieldOff, X } from 'lucide-react';
import { listAdminApiTokensPage, revokeAdminApiToken, type PaginatedAdminApiTokensResponse } from '../../api/client';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { formatRoleLabel } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { useToast } from '../ToastProvider';
import { BarList, Legend } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { DonutChart, formatCount } from '../viz';
import { TokenDrawer, type NewToken } from './TokenDrawer';
import { FilterSelect, Notice, RefreshButton, SearchField, Toolbar, daysTone, daysUntil, useSearchBox } from './controls';
import { useWhen } from './useWhen';

type Status = 'all' | AdminApiTokenStatus;
const STATUSES = [
  { value: 'active', label: 'Active' },
  { value: 'revoked', label: 'Revoked' },
  { value: 'all', label: 'All statuses' },
] as const;
const MAX_BARS = 8;
const MONTH_MS = 30 * 86_400_000;

const toStatus = (raw: string | undefined): Status => (raw === 'revoked' || raw === 'all' ? raw : 'active');
const daysText = (days: number) => (days === 0 ? 'Expired' : days === 1 ? '1 day' : `${days.toLocaleString('en-US')} days`);

function DaysLeftCard({ tokens }: { tokens: readonly AdminApiToken[] }) {
  const dated = tokens
    .map((t) => ({ t, days: daysUntil(t.expiresAt) }))
    .sort((a, b) => (a.days ?? Infinity) - (b.days ?? Infinity));
  const withEnd = dated.filter((d): d is { t: AdminApiToken; days: number } => d.days !== null);
  const never = dated.length - withEnd.length;
  return (
    <Card span={8} icon={Clock} title="Token expiration" finding={describeTokenExpiry(dated.map((d) => ({ daysLeft: d.days })))} testId="token-days-card">
      {withEnd.length === 0 ? (
        <EmptyArt size="sm" scene="done" title="No expiring tokens" detail="Setting an expiration date limits exposure if a token is compromised." />
      ) : (
        <>
          <BarList
            label="Days remaining by token"
            items={withEnd.slice(0, MAX_BARS).map(({ t, days }) => ({
              id: t.tokenId,
              label: t.name,
              value: days,
              display: daysText(days),
              color: days <= 7 ? 'var(--bad-fill)' : days <= 30 ? 'var(--warn-fill)' : 'var(--viz-1)',
            }))}
          />
          {withEnd.length > MAX_BARS || never > 0 ? (
            <p className="mt-3.5 text-small text-muted">
              {[
                withEnd.length > MAX_BARS ? `${withEnd.length - MAX_BARS} more with expiration dates` : '',
                never > 0 ? `${never} with no expiration` : '',
              ]
                .filter(Boolean)
                .join(', ')}
            </p>
          ) : null}
        </>
      )}
    </Card>
  );
}

function LastUseCard({ tokens }: { tokens: readonly AdminApiToken[] }) {
  const never = tokens.filter((t) => !t.lastUsedAt).length;
  const recent = tokens.filter((t) => t.lastUsedAt && Date.now() - Date.parse(t.lastUsedAt) < MONTH_MS).length;
  const parts = [
    { id: 'recent', label: 'Last 30 days', value: recent, color: 'var(--viz-1)' },
    { id: 'older', label: 'Over 30 days ago', value: tokens.length - recent - never, color: 'var(--heat-2)' },
    { id: 'never', label: 'Never', value: never, color: 'var(--viz-0)' },
  ].filter((p) => p.value > 0);
  return (
    <Card span={4} icon={Activity} title="Last used" finding={never > 0 ? `**${never} of ${tokens.length}** never used.` : null} testId="token-use-card">
      <DonutChart
        label="Tokens by when they were last used"
        height={150}
        format={formatCount}
        parts={parts.map((p) => ({ ...p, display: formatCount(p.value) }))}
        centre={
          <>
            <b className="block text-title font-semibold text-secondary-ink">{formatCount(tokens.length)}</b>
            <span className="text-caption text-muted">{tokens.length === 1 ? 'token' : 'tokens'}</span>
          </>
        }
      />
      <Legend className="mt-3" items={parts.map((p) => ({ label: p.label, color: p.color, display: formatCount(p.value) }))} />
    </Card>
  );
}

/** Shows a new token once, with a button to copy it. */
function NewTokenNotice({ token, onClose }: { token: NewToken; onClose: () => void }) {
  const { pushToast } = useToast();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(token.rawToken);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      pushToast({ variant: 'warning', title: 'Select and copy the token manually' });
    }
  }
  return (
    <Notice
      tone="good"
      icon={KeyRound}
      role="status"
      testId="admin-token-one-time-reveal"
      action={
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" data-testid="btn-copy-admin-token" onClick={() => void copy()} className="ledger-btn-secondary">
            {copied ? <Check className="size-3.5 text-good" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
            {copied ? 'Copied' : 'Copy token'}
          </button>
          <button
            type="button"
            aria-label="Dismiss one-time API token"
            onClick={onClose}
            className="grid size-10 place-items-center rounded-lg text-mid transition-colors hover:bg-well hover:text-ink sm:size-8"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      }
    >
      <p className="text-body font-semibold text-ink">Copy the token for “{token.name}” now</p>
      <p className="mt-0.5 text-mid">
        You cannot see it again after closing this. Send it as <code>Authorization: Bearer &lt;token&gt;</code>.
      </p>
      <code
        data-testid="admin-token-raw-value"
        className="mt-2 block overflow-x-auto rounded-lg border border-line bg-card px-3 py-2 text-small text-ink select-all"
      >
        {token.rawToken}
      </code>
    </Notice>
  );
}

export function AccessTokensView({ open, onOpen, onClose }: { open: boolean; onOpen: () => void; onClose: () => void }) {
  const { route, setParams } = useRoute();
  const { role, capabilities, tree } = useSession();
  const { pushToast } = useToast();
  const when = useWhen();
  const canManage = !role || role === 'org_admin' || role === 'bu_admin';
  const query = route.params.q ?? '';
  const status = toStatus(route.params.status);

  const [pageData, setPageData] = useState<PaginatedAdminApiTokensResponse | null>(null);
  const [place, setPlace] = useState({ page: 1, size: 25, of: '' });
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [toRevoke, setToRevoke] = useState<AdminApiToken | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [created, setCreated] = useState<NewToken | null>(null);
  const [search, setSearch] = useSearchBox(query, (next) => setParams({ q: next || undefined }, { replace: true }));
  const filters = `${status}|${query}`;
  const page = place.of === filters ? place.page : 1;
  const tokens = pageData?.tokens ?? null;
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let current = true;
    setBusy(true);
    setError(null);
    listAdminApiTokensPage({
      status,
      search: query.trim() || undefined,
      page,
      pageSize: place.size,
    })
      .then((res) => current && setPageData(res))
      .catch((err) => current && setError(err instanceof Error ? err.message : 'Unable to load API tokens.'))
      .finally(() => current && setBusy(false));
    return () => {
      current = false;
    };
  }, [status, query, page, place.size, tick]);

  const units = useMemo(
    () => new Map((tree?.organizations ?? []).flatMap((o) => o.businessUnits).map((b) => [b.buId, b.name])),
    [tree],
  );
  const unitText = (id: string | null) => (id ? (units.get(id) ?? id) : 'Organization');
  const totalCount = pageData?.total ?? 0;
  const totalPages = Math.max(1, pageData?.totalPages ?? Math.ceil(totalCount / place.size));
  const currentPage = Math.min(page, totalPages);
  const shown = tokens ?? [];
  const inUse = (tokens ?? []).filter((t) => t.status === 'active');

  async function revoke() {
    if (!toRevoke) return;
    const token = toRevoke;
    setRevoking(true);
    try {
      await revokeAdminApiToken(token.tokenId);
      setToRevoke(null);
      pushToast({ variant: 'success', title: `Revoked token "${token.name}"`, description: 'Requests authenticating with this token will be rejected immediately.' });
      reload();
    } catch (err) {
      pushToast({ variant: 'error', title: 'Could not revoke token', description: err instanceof Error ? err.message : 'Try again in a moment.' });
    } finally {
      setRevoking(false);
    }
  }

  const neverAny = tokens?.length === 0 && status === 'active' && !query;

  return (
    <div className="space-y-[18px]" data-testid="admin-api-tokens-panel">
      {capabilities.iapProtected ? (
        <Notice icon={ShieldAlert} testId="admin-tokens-iap-notice">
          <strong className="font-semibold">Google Cloud IAP protects this console.</strong> Automated clients must authenticate
          through IAP in addition to presenting an API token.
        </Notice>
      ) : null}
      {created ? <NewTokenNotice token={created} onClose={() => setCreated(null)} /> : null}

      <Grid>
        {!tokens && !error ? (
          <>
            <Card span={8} icon={Clock} title="Token expiration">
              <Skeleton className="h-[230px] w-full" />
            </Card>
            <Card span={4} icon={Activity} title="Last used">
              <Skeleton className="h-[230px] w-full" />
            </Card>
          </>
        ) : inUse.length > 0 ? (
          <>
            <DaysLeftCard tokens={inUse} />
            <LastUseCard tokens={inUse} />
          </>
        ) : null}

        <Card span={12} flush label="API tokens">
          <Toolbar end={<RefreshButton label="Refresh API tokens" busy={busy} onClick={reload} />}>
            <SearchField
              id="admin-tokens-search-input"
              testId="admin-tokens-search-input"
              label="Search API tokens by name, prefix, role, or scope"
              placeholder="Search name, prefix, or role…"
              clearLabel="Clear token search"
              className="w-full sm:w-72"
              value={search}
              onChange={setSearch}
            />
            <FilterSelect
              id="admin-tokens-status-filter"
              label="Filter API tokens by status"
              value={status}
              onChange={(next) => setParams({ status: next === 'active' ? undefined : next }, { replace: true })}
              options={STATUSES}
            />
          </Toolbar>

          {error ? (
            <div className="px-[18px] pb-[18px]">
              <LoadError what="API tokens" detail={error} onRetry={reload} />
            </div>
          ) : !tokens ? (
            <div className="px-[18px] pb-[18px]" aria-busy="true">
              <Skeleton className="h-60 w-full" />
            </div>
          ) : shown.length === 0 ? (
            <EmptyArt
              className="border-t border-line"
              scene={neverAny ? 'list' : 'search'}
              title={neverAny ? 'No API tokens yet' : query.trim() ? 'No API tokens match your search' : 'No API tokens with this status'}
              detail={neverAny ? 'Create a token for scheduled exports, Terraform, or internal automation.' : undefined}
              action={
                query.trim() ? (
                  <button type="button" onClick={() => setSearch('')} className="ledger-btn-secondary">
                    Clear search
                  </button>
                ) : canManage ? (
                  <button type="button" onClick={onOpen} className="ledger-btn-secondary">
                    Create API token
                  </button>
                ) : undefined
              }
            />
          ) : (
            <Table
              bare
              label="API tokens"
              minWidth={860}
              footer={
                totalCount > place.size || currentPage > 1 ? (
                  <PaginationBar
                    page={currentPage}
                    pageSize={place.size}
                    total={totalCount}
                    totalPages={totalPages}
                    itemLabel="tokens"
                    onPageChange={(next) => setPlace((p) => ({ ...p, page: next, of: filters }))}
                    onPageSizeChange={(size) => setPlace({ page: 1, size, of: filters })}
                  />
                ) : null
              }
            >
              <thead>
                <tr>
                  <Th>Token</Th>
                  <Th>Role and business unit</Th>
                  <Th>Scopes</Th>
                  <Th>Expires</Th>
                  <Th>Last used</Th>
                  <Th align="right">Action</Th>
                </tr>
              </thead>
              <tbody>
                {shown.map((t) => {
                  const days = daysUntil(t.expiresAt);
                  return (
                    <tr key={t.tokenId} data-testid={`admin-token-row-${t.tokenId}`}>
                      <td className="max-w-[240px]">
                        <div className="flex items-center gap-2.5">
                          <IconTile icon={KeyRound} tone={t.status === 'revoked' ? 'plain' : 'blue'} size="sm" />
                          <div className="min-w-0">
                            <p className="flex flex-wrap items-center gap-1.5 font-medium text-ink">
                              {t.name}
                              {t.status === 'revoked' ? <Chip tone="bad">Revoked</Chip> : null}
                            </p>
                            <p className="font-code text-caption text-muted">{t.tokenPrefix}…</p>
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap">
                        <p className="text-ink">{formatRoleLabel(t.role)}</p>
                        <p className="text-caption text-muted">{unitText(t.buId)}</p>
                      </td>
                      <td className="max-w-[200px] text-mid">
                        {t.scopes.length > 0 ? (
                          <span className="block truncate font-code text-caption" title={t.scopes.join(', ')}>
                            {t.scopes.slice(0, 3).join(', ')}
                            {t.scopes.length > 3 ? ` +${t.scopes.length - 3}` : ''}
                          </span>
                        ) : (
                          'Full role permissions'
                        )}
                      </td>
                      <td className="whitespace-nowrap">
                        <Chip tone={t.status === 'revoked' ? 'plain' : days !== null && days <= 7 ? 'bad' : daysTone(days, 30)}>
                          {days === null ? 'No expiration' : days === 0 ? 'Expired' : `${daysText(days)} left`}
                        </Chip>
                        {t.expiresAt ? <p className="mt-0.5 text-caption text-muted">{when.day(t.expiresAt)}</p> : null}
                      </td>
                      <td className="whitespace-nowrap text-mid">{t.lastUsedAt ? when.time(t.lastUsedAt) : 'Not used yet'}</td>
                      <td className="text-right whitespace-nowrap">
                        {canManage && t.status === 'active' ? (
                          <button
                            type="button"
                            data-testid={`revoke-admin-token-${t.tokenId}`}
                            onClick={() => setToRevoke(t)}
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

      <TokenDrawer
        open={open}
        onClose={onClose}
        onCreated={(token) => {
          setCreated(token);
          reload();
        }}
      />

      {toRevoke ? (
        <Dialog
          title={`Revoke "${toRevoke.name}"?`}
          icon={ShieldOff}
          tone="bad"
          busy={revoking}
          onClose={() => setToRevoke(null)}
          testId="revoke-admin-token-dialog"
          footer={
            <>
              <button type="button" disabled={revoking} onClick={() => setToRevoke(null)} className="ledger-btn-secondary">
                Cancel
              </button>
              <button
                type="button"
                data-testid={`confirm-revoke-admin-token-${toRevoke.tokenId}`}
                disabled={revoking}
                onClick={() => void revoke()}
                className="ledger-btn-danger"
              >
                {revoking ? 'Revoking…' : 'Revoke token'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            Any client authenticating with <span className="font-code text-ink">{toRevoke.tokenPrefix}…</span> will lose access
            immediately.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
