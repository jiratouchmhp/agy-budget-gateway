import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AdminKeyRecord,
  HierarchyTreeResponse,
  PaginatedKeysResponse,
  ServiceAccount,
  ServiceAccountStatus,
  UserRole,
} from '@agy/shared';
import {
  AlertTriangle,
  Bot,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  ShieldOff,
} from 'lucide-react';
import {
  createServiceAccount,
  getAdminKeys,
  getHierarchy,
  listServiceAccounts,
  revokeAdminKey,
  revokeServiceAccount,
} from '../api/client';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { PaginationBar } from '../components/PaginationBar';
import { PrelineEmptyState } from '../components/preline/PrelinePrimitives';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import { StatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { formatCurrency, formatDateTime } from '../utils/format';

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

// ---------------------------------------------------------------------------
// Workload Identities (CI/CD Service Accounts — WIF OIDC)
// ---------------------------------------------------------------------------

const WIF_ISSUER_PRESETS = [
  {
    id: 'github',
    label: 'GitHub Actions',
    issuer: 'https://token.actions.githubusercontent.com',
    subjectHint: 'repo:org/repo:ref:refs/heads/main',
  },
  {
    id: 'gcp',
    label: 'Google Cloud',
    issuer: 'https://accounts.google.com',
    subjectHint: '105312345678901234567',
  },
  {
    id: 'gitlab',
    label: 'GitLab CI',
    issuer: 'https://gitlab.com',
    subjectHint: 'project_path:org/repo:ref_type:branch:ref:main',
  },
] as const;

interface WorkloadIdentitiesPanelProps {
  userRole?: UserRole | null;
}

export function WorkloadIdentitiesPanel({ userRole = null }: WorkloadIdentitiesPanelProps) {
  const { pushToast } = useToast();
  const canManage = !userRole || userRole === 'org_admin' || userRole === 'bu_admin';

  const [accounts, setAccounts] = useState<ServiceAccount[]>([]);
  const [hierarchy, setHierarchy] = useState<HierarchyTreeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | ServiceAccountStatus>('active');
  const [search, setSearch] = useState('');
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  // Create Workload Identity Drawer state
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [selectedTeamId, setSelectedTeamId] = useState('');
  const [wifIssuer, setWifIssuer] = useState<string>(WIF_ISSUER_PRESETS[0].issuer);
  const [wifSubjectPattern, setWifSubjectPattern] = useState('');
  const [allowedCidrsRaw, setAllowedCidrsRaw] = useState('');
  const [monthlyUsdLimit, setMonthlyUsdLimit] = useState('100');
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const teamOptions = useMemo(() => {
    const list: Array<{
      orgId: string;
      buId: string;
      buName: string;
      teamId: string;
      teamName: string;
    }> = [];
    for (const org of hierarchy?.organizations ?? []) {
      for (const bu of org.businessUnits) {
        for (const tm of bu.teams) {
          list.push({
            orgId: org.orgId,
            buId: bu.buId,
            buName: bu.name,
            teamId: tm.teamId,
            teamName: tm.name,
          });
        }
      }
    }
    return list;
  }, [hierarchy]);

  const teamLabelById = useMemo(
    () => new Map(teamOptions.map((t) => [t.teamId, `${t.buName} / ${t.teamName}`])),
    [teamOptions],
  );

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const saList = await listServiceAccounts({
        status: statusFilter,
      });
      setAccounts(saList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load workload identities');
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    let active = true;
    getHierarchy({ includeUsers: false })
      .then((tree) => {
        if (active && tree) setHierarchy(tree);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const filteredAccounts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return accounts;
    return accounts.filter((sa) => {
      const teamLabel = teamLabelById.get(sa.teamId) ?? sa.teamId;
      return [
        sa.name,
        sa.saId,
        sa.description ?? '',
        sa.wifIssuer,
        sa.wifSubjectPattern,
        teamLabel,
        ...sa.allowedCidrs,
      ]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [accounts, search, teamLabelById]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  function openCreateDrawer() {
    setName('');
    setDescription('');
    setSelectedTeamId(teamOptions[0]?.teamId ?? '');
    setWifIssuer(WIF_ISSUER_PRESETS[0].issuer);
    setWifSubjectPattern('');
    setAllowedCidrsRaw('');
    setMonthlyUsdLimit('100');
    setFormError(null);
    setCreateOpen(true);
  }

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    if (trimmedName.length < 2) {
      setFormError('Enter a workload identity name (at least 2 characters).');
      return;
    }
    const targetTeam = teamOptions.find((t) => t.teamId === selectedTeamId);
    if (!targetTeam) {
      setFormError('Select a owning team for budget attribution.');
      return;
    }
    const parsedLimit = Number(monthlyUsdLimit);
    if (!Number.isFinite(parsedLimit) || parsedLimit < 0) {
      setFormError('Monthly USD limit must be a non-negative number.');
      return;
    }
    const cidrs = allowedCidrsRaw
      .split(/[,\n\s]+/)
      .map((c) => c.trim())
      .filter(Boolean);

    setCreating(true);
    try {
      await createServiceAccount({
        name: trimmedName,
        description: description.trim() || null,
        orgId: targetTeam.orgId,
        buId: targetTeam.buId,
        teamId: targetTeam.teamId,
        wifIssuer: wifIssuer.trim(),
        wifSubjectPattern: wifSubjectPattern.trim(),
        allowedCidrs: cidrs,
        monthlyUsdLimit: parsedLimit,
      });
      setCreateOpen(false);
      pushToast({
        variant: 'success',
        title: `Created workload identity "${trimmedName}"`,
        description: `Bound to ${targetTeam.teamName} with ${formatCurrency(parsedLimit, 2)}/mo cap.`,
      });
      await loadData();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to create workload identity');
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(sa: ServiceAccount) {
    setRevokingId(sa.saId);
    try {
      await revokeServiceAccount(sa.saId, 'admin_console_revocation');
      setConfirmRevokeId(null);
      pushToast({
        variant: 'success',
        title: `Revoked "${sa.name}"`,
        description: 'OIDC federation tokens for this workload identity are now rejected.',
      });
      await loadData();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Revocation failed',
        description: err instanceof Error ? err.message : 'Unable to revoke workload identity',
      });
    } finally {
      setRevokingId(null);
    }
  }

  const activePreset = WIF_ISSUER_PRESETS.find((p) => p.issuer === wifIssuer.trim());

  return (
    <div className="space-y-4" data-testid="workload-identities-panel">
      {/* Toolbar */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
            <input
              id="workloads-search-input"
              data-testid="workloads-search-input"
              aria-label="Search workload identities by name, issuer, or subject"
              type="text"
              placeholder="Search name, issuer, subject…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="preline-search-soft h-9 pl-8.5 text-xs"
            />
          </div>

          <select
            id="workloads-status-filter"
            aria-label="Filter workload identities by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | ServiceAccountStatus)}
            className="ledger-input h-9 w-36 py-1 text-xs"
          >
            <option value="active">Active</option>
            <option value="revoked">Revoked</option>
            <option value="all">All Statuses</option>
          </select>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadData()}
            className="ledger-btn-secondary h-9"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
          {canManage ? (
            <button
              type="button"
              id="btn-create-workload-identity"
              data-testid="btn-create-workload-identity"
              onClick={openCreateDrawer}
              className="ledger-btn-primary h-9"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              Create Workload Identity
            </button>
          ) : null}
        </div>
      </div>

      {/* Table / Empty / Error */}
      {error ? (
        <ErrorBanner message={error} onRetry={() => void loadData()} />
      ) : loading && accounts.length === 0 ? (
        <LoadingLedger rows={5} />
      ) : filteredAccounts.length === 0 ? (
        <div className="preline-card">
          <PrelineEmptyState
            title={
              search.trim()
                ? 'No workload identities match your search'
                : 'No workload identities configured'
            }
            description="Register keyless CI/CD pipelines (GitHub Actions, Google Cloud Build, GitLab CI) using OIDC Workload Identity Federation with per-workload monthly USD caps and CIDR restrictions."
            actionLabel={
              search.trim()
                ? 'Clear Search'
                : canManage
                  ? 'Create Workload Identity'
                  : undefined
            }
            onAction={
              search.trim()
                ? () => setSearch('')
                : canManage
                  ? openCreateDrawer
                  : undefined
            }
          />
        </div>
      ) : (
        <section className="preline-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] border-collapse text-left text-xs">
              <thead>
                <tr>
                  <th className="ledger-th">Workload Name</th>
                  <th className="ledger-th">Team</th>
                  <th className="ledger-th">WIF Issuer &amp; Subject Pattern</th>
                  <th className="ledger-th">Allowed CIDRs</th>
                  <th className="ledger-th text-right">Monthly Cap</th>
                  <th className="ledger-th">Status / Last Used</th>
                  <th className="ledger-th text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filteredAccounts.map((sa) => {
                  const isConfirming = confirmRevokeId === sa.saId;
                  return (
                    <tr
                      key={sa.saId}
                      data-testid={`workload-row-${sa.saId}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="max-w-[190px] px-3.5 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <Bot className="h-3.5 w-3.5 shrink-0 text-plot" aria-hidden="true" />
                          <span className="truncate font-semibold text-ink">{sa.name}</span>
                        </div>
                        {sa.description ? (
                          <p className="mt-0.5 truncate text-[11px] text-muted">{sa.description}</p>
                        ) : (
                          <p className="mt-0.5 truncate font-mono-tabular text-[10.5px] text-muted">
                            {sa.saId}
                          </p>
                        )}
                      </td>
                      <td className="max-w-[160px] px-3.5 py-2.5 text-[11.5px] text-mid">
                        <span className="block truncate">
                          {teamLabelById.get(sa.teamId) ?? sa.teamId}
                        </span>
                      </td>
                      <td className="max-w-[240px] px-3.5 py-2.5 font-mono-tabular text-[11px]">
                        <p className="truncate text-ink" title={sa.wifIssuer}>
                          {sa.wifIssuer}
                        </p>
                        <p className="truncate text-[10.5px] text-muted" title={sa.wifSubjectPattern}>
                          sub: {sa.wifSubjectPattern}
                        </p>
                      </td>
                      <td className="max-w-[160px] px-3.5 py-2.5 font-mono-tabular text-[11px]">
                        {sa.allowedCidrs.length > 0 ? (
                          <div className="flex flex-wrap gap-1">
                            {sa.allowedCidrs.slice(0, 2).map((cidr) => (
                              <span
                                key={cidr}
                                className="rounded border border-line bg-well px-1.5 py-0.5 text-[10px] text-mid"
                              >
                                {cidr}
                              </span>
                            ))}
                            {sa.allowedCidrs.length > 2 ? (
                              <span className="text-[10px] text-muted">
                                +{sa.allowedCidrs.length - 2}
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <span className="text-muted">Any IP</span>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-mono-tabular font-semibold text-ink whitespace-nowrap">
                        {formatCurrency(sa.monthlyUsdLimit, 2)}
                      </td>
                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                        <StatusTag
                          label={sa.status === 'active' ? 'ACTIVE' : 'REVOKED'}
                          tone={sa.status === 'active' ? 'healthy' : 'blocked'}
                          mono
                        />
                        <p className="mt-0.5 font-mono-tabular text-[10.5px] text-muted">
                          {sa.lastUsedAt ? formatDateTime(sa.lastUsedAt) : 'Never used'}
                        </p>
                      </td>
                      <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                        {canManage && sa.status === 'active' ? (
                          isConfirming ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={revokingId === sa.saId}
                                onClick={() => void handleRevoke(sa)}
                                className="rounded-lg bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
                              >
                                {revokingId === sa.saId ? 'Revoking…' : 'Confirm'}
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
                              data-testid={`revoke-workload-${sa.saId}`}
                              onClick={() => setConfirmRevokeId(sa.saId)}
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
        </section>
      )}

      {/* Create Workload Identity Slide-Over Drawer */}
      <SlideOverDrawer
        open={createOpen}
        onClose={() => !creating && setCreateOpen(false)}
        title="Create Workload Identity (CI/CD)"
        subtitle="Keyless OIDC Workload Identity Federation for GitHub Actions, Cloud Build, and automated pipelines."
        testId="create-workload-identity-drawer"
        footer={
          <>
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              disabled={creating}
              className="ledger-btn-secondary"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="create-workload-identity-form"
              data-testid="btn-submit-workload-identity"
              disabled={creating}
              className="ledger-btn-primary"
            >
              {creating ? 'Creating…' : 'Create Workload Identity'}
            </button>
          </>
        }
      >
        <form
          id="create-workload-identity-form"
          onSubmit={handleCreateSubmit}
          className="space-y-4"
        >
          {formError ? (
            <div
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked"
            >
              {formError}
            </div>
          ) : null}

          <div>
            <label htmlFor="wi-name" className="ledger-label">
              Workload Name
            </label>
            <input
              id="wi-name"
              data-testid="wi-name"
              type="text"
              required
              minLength={2}
              maxLength={120}
              placeholder="e.g. github-pr-reviewer"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="ledger-input"
            />
          </div>

          <div>
            <label htmlFor="wi-description" className="ledger-label">
              Description (Optional)
            </label>
            <input
              id="wi-description"
              type="text"
              maxLength={500}
              placeholder="Automated code review bot for payments repository"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="ledger-input"
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="wi-team" className="ledger-label">
                Owning Team
              </label>
              <select
                id="wi-team"
                data-testid="wi-team"
                required
                value={selectedTeamId}
                onChange={(e) => setSelectedTeamId(e.target.value)}
                className="ledger-input"
              >
                <option value="">Select team…</option>
                {teamOptions.map((tm) => (
                  <option key={tm.teamId} value={tm.teamId}>
                    {tm.buName} / {tm.teamName}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="wi-monthly-limit" className="ledger-label">
                Monthly Budget Cap (USD)
              </label>
              <input
                id="wi-monthly-limit"
                data-testid="wi-monthly-limit"
                type="number"
                min="0"
                step="1"
                required
                value={monthlyUsdLimit}
                onChange={(e) => setMonthlyUsdLimit(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>

          <div className="space-y-2.5 rounded-xl border border-line bg-paper/60 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="wi-issuer" className="ledger-label mb-0">
                OIDC WIF Issuer URL
              </label>
              <div className="flex flex-wrap gap-1.5">
                {WIF_ISSUER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`wi-preset-${preset.id}`}
                    onClick={() => setWifIssuer(preset.issuer)}
                    className={`rounded-md border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
                      wifIssuer.trim() === preset.issuer
                        ? 'border-plot bg-accent-subtle text-plot'
                        : 'border-line bg-card text-mid hover:border-plot hover:text-plot'
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
            <input
              id="wi-issuer"
              data-testid="wi-issuer"
              type="url"
              required
              placeholder="https://token.actions.githubusercontent.com"
              value={wifIssuer}
              onChange={(e) => setWifIssuer(e.target.value)}
              className="ledger-input font-mono-tabular"
            />

            <div>
              <label htmlFor="wi-subject-pattern" className="ledger-label">
                WIF Subject Pattern (<code className="font-mono-tabular">sub</code> claim)
              </label>
              <input
                id="wi-subject-pattern"
                data-testid="wi-subject-pattern"
                type="text"
                required
                maxLength={512}
                placeholder={activePreset?.subjectHint ?? 'repo:org/repo:ref:refs/heads/main'}
                value={wifSubjectPattern}
                onChange={(e) => setWifSubjectPattern(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                Exact subject match or wildcard pattern matched against the verified OIDC{' '}
                <code className="font-mono-tabular">sub</code> claim.
              </p>
            </div>
          </div>

          <div>
            <label htmlFor="wi-allowed-cidrs" className="ledger-label">
              Allowed Source CIDRs (Optional)
            </label>
            <input
              id="wi-allowed-cidrs"
              data-testid="wi-allowed-cidrs"
              type="text"
              placeholder="e.g. 34.120.0.0/16, 140.82.112.0/20"
              value={allowedCidrsRaw}
              onChange={(e) => setAllowedCidrsRaw(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
            <p className="ledger-hint">
              Comma-separated IPv4/IPv6 CIDR blocks permitted to authenticate as this workload.
              Leave blank to allow any egress IP.
            </p>
          </div>
        </form>
      </SlideOverDrawer>
    </div>
  );
}
