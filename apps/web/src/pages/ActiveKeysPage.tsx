import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AccessReviewCampaign,
  AccessReviewCampaignStatus,
  AccessReviewScopeType,
  AdminApiToken,
  AdminApiTokenStatus,
  AdminKeyRecord,
  HierarchyTreeResponse,
  OpsCapabilities,
  PaginatedKeysResponse,
  ServiceAccount,
  ServiceAccountStatus,
  UserRole,
} from '@agy/shared';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Info,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  ShieldOff,
  UserCheck,
  UserMinus,
  X,
} from 'lucide-react';
import {
  createAccessReviewCampaign,
  createAdminApiToken,
  createServiceAccount,
  decideAccessReviewItem,
  getAccessReviewCampaign,
  getAdminKeys,
  getCapabilities,
  getHierarchy,
  listAccessReviews,
  listAdminApiTokens,
  listServiceAccounts,
  revokeAdminApiToken,
  revokeAdminKey,
  revokeServiceAccount,
  type EnrichedAccessReviewItem,
  type EnrichedAccessReviewWithItems,
} from '../api/client';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { PaginationBar } from '../components/PaginationBar';
import { PrelineEmptyState } from '../components/preline/PrelinePrimitives';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import { StatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { formatCurrency, formatDateTime, formatRoleLabel, pluralize } from '../utils/format';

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

// ---------------------------------------------------------------------------
// Scoped Programmatic Admin API Tokens (`pat_agy_*`)
// ---------------------------------------------------------------------------

interface AdminApiTokensPanelProps {
  userRole?: UserRole | null;
  /** Read from the server when the parent page does not pass it. */
  capabilities?: OpsCapabilities | null;
}

const ORG_ADMIN_TOKEN_ROLES: UserRole[] = [
  'org_admin',
  'bu_admin',
  'team_manager',
  'finops_viewer',
  'security_auditor',
  'developer',
];

const BU_ADMIN_TOKEN_ROLES: UserRole[] = ['bu_admin', 'team_manager', 'developer'];

export function AdminApiTokensPanel({
  userRole = null,
  capabilities: capabilitiesProp,
}: AdminApiTokensPanelProps) {
  const { pushToast } = useToast();
  const isBuAdmin = userRole === 'bu_admin';
  const canManage = !userRole || userRole === 'org_admin' || isBuAdmin;
  const availableRoles = isBuAdmin ? BU_ADMIN_TOKEN_ROLES : ORG_ADMIN_TOKEN_ROLES;

  const [loadedCapabilities, setLoadedCapabilities] = useState<OpsCapabilities | null>(null);
  const capabilities = capabilitiesProp ?? loadedCapabilities;
  const needsCapabilities = capabilitiesProp === undefined;

  useEffect(() => {
    if (!needsCapabilities) return;
    let active = true;
    getCapabilities()
      .then((caps) => {
        if (active) setLoadedCapabilities(caps);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [needsCapabilities]);

  const [tokens, setTokens] = useState<AdminApiToken[]>([]);
  const [hierarchy, setHierarchy] = useState<HierarchyTreeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | AdminApiTokenStatus>('active');
  const [search, setSearch] = useState('');
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  // One-time revealed raw token after creation
  const [revealedToken, setRevealedToken] = useState<{
    name: string;
    rawToken: string;
  } | null>(null);
  const [copiedRawToken, setCopiedRawToken] = useState(false);

  // Mint Token Drawer state
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [role, setRole] = useState<UserRole>(isBuAdmin ? 'bu_admin' : 'finops_viewer');
  const [buId, setBuId] = useState('');
  const [scopesRaw, setScopesRaw] = useState('');
  const [expiresInDays, setExpiresInDays] = useState('90');
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const buOptions = useMemo(
    () => (hierarchy?.organizations?.[0]?.businessUnits ?? []).filter((b) => b.active),
    [hierarchy],
  );

  const buNameById = useMemo(
    () => new Map(buOptions.map((b) => [b.buId, b.name])),
    [buOptions],
  );

  const loadTokens = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listAdminApiTokens({ status: statusFilter });
      setTokens(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load admin API tokens');
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    void loadTokens();
  }, [loadTokens]);

  useEffect(() => {
    let active = true;
    getHierarchy({ includeUsers: false })
      .then((h) => {
        if (active && h) setHierarchy(h);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const filteredTokens = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return tokens;
    return tokens.filter((t) =>
      [t.name, t.tokenPrefix, t.role, t.buId ?? '', buNameById.get(t.buId ?? '') ?? '', ...t.scopes]
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }, [tokens, search, buNameById]);

  function openCreateDrawer() {
    setName('');
    setRole(isBuAdmin ? 'bu_admin' : 'finops_viewer');
    setBuId('');
    setScopesRaw('');
    setExpiresInDays('90');
    setFormError(null);
    setCreateOpen(true);
  }

  async function handleCopyRawToken(raw: string) {
    try {
      await navigator.clipboard.writeText(raw);
      setCopiedRawToken(true);
      window.setTimeout(() => setCopiedRawToken(false), 1800);
    } catch {
      pushToast({ variant: 'warning', title: 'Select and copy the token manually' });
    }
  }

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    if (trimmedName.length < 2) {
      setFormError('Token name must be at least 2 characters.');
      return;
    }
    const scopes = scopesRaw
      .split(/[,\n\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const parsedDays = expiresInDays === 'never' ? null : Number(expiresInDays);

    setCreating(true);
    try {
      const res = await createAdminApiToken({
        name: trimmedName,
        role,
        buId: buId || null,
        scopes,
        expiresInDays: parsedDays && parsedDays > 0 ? parsedDays : null,
      });
      setCreateOpen(false);
      setRevealedToken({ name: trimmedName, rawToken: res.rawToken });
      setCopiedRawToken(false);
      pushToast({
        variant: 'success',
        title: `Minted API token "${trimmedName}"`,
        description: 'Copy the one-time pat_agy_* secret now — it will not be shown again.',
      });
      await loadTokens();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to mint admin API token');
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(token: AdminApiToken) {
    setRevokingId(token.tokenId);
    try {
      await revokeAdminApiToken(token.tokenId);
      setConfirmRevokeId(null);
      pushToast({
        variant: 'success',
        title: `Revoked token "${token.name}"`,
        description: `Prefix ${token.tokenPrefix}… is immediately rejected on API requests.`,
      });
      await loadTokens();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Revocation failed',
        description: err instanceof Error ? err.message : 'Unable to revoke token',
      });
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <div className="space-y-4" data-testid="admin-api-tokens-panel">
      {capabilities?.iapProtected ? (
        <div
          data-testid="admin-tokens-iap-notice"
          className="flex items-start gap-2.5 rounded-xl border border-line bg-paper px-4 py-3 text-xs leading-relaxed text-mid"
        >
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
          <p>
            <strong className="font-semibold text-ink">
              A token alone is not enough on this site.
            </strong>{' '}
            Google sign-in protects it, so a script or tool that uses a token must also be able to
            pass Google sign-in. Otherwise it is stopped before the token is checked.
          </p>
        </div>
      ) : null}

      {/* One-Time Revealed Token Box */}
      {revealedToken ? (
        <div
          role="status"
          data-testid="admin-token-one-time-reveal"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-healthy-border bg-positive-soft/65 px-4 py-3.5"
        >
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-positive">
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>One-Time Admin API Token for “{revealedToken.name}” — copy now</span>
            </div>
            <p className="text-[11px] text-mid">
              Pass as <code className="font-mono-tabular text-ink">Authorization: Bearer &lt;token&gt;</code>.
              For security, only the SHA-256 hash is stored and this value cannot be retrieved later.
            </p>
            <code
              data-testid="admin-token-raw-value"
              className="mt-1 block truncate rounded-lg border border-status-healthy-border/70 bg-card px-3 py-1.5 font-mono-tabular text-xs font-medium text-ink select-all"
            >
              {revealedToken.rawToken}
            </code>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-testid="btn-copy-admin-token"
              onClick={() => void handleCopyRawToken(revealedToken.rawToken)}
              className="ledger-btn-primary h-8 px-3 text-xs"
            >
              {copiedRawToken ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedRawToken ? 'Copied' : 'Copy Token'}
            </button>
            <button
              type="button"
              aria-label="Dismiss one-time API token"
              onClick={() => setRevealedToken(null)}
              className="grid size-8 place-items-center rounded-lg border border-line bg-card text-muted hover:bg-well hover:text-ink"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      ) : null}

      {/* Toolbar */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
            <input
              id="admin-tokens-search-input"
              data-testid="admin-tokens-search-input"
              aria-label="Search admin API tokens"
              type="text"
              placeholder="Search name, prefix, role, scope…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="preline-search-soft h-9 pl-8.5 text-xs"
            />
          </div>

          <select
            id="admin-tokens-status-filter"
            aria-label="Filter admin API tokens by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | AdminApiTokenStatus)}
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
            onClick={() => void loadTokens()}
            className="ledger-btn-secondary h-9"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
          {canManage ? (
            <button
              type="button"
              id="btn-mint-admin-token"
              data-testid="btn-mint-admin-token"
              onClick={openCreateDrawer}
              className="ledger-btn-primary h-9"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              Mint API Token
            </button>
          ) : null}
        </div>
      </div>

      {/* Table */}
      {error ? (
        <ErrorBanner message={error} onRetry={() => void loadTokens()} />
      ) : loading && tokens.length === 0 ? (
        <LoadingLedger rows={4} />
      ) : filteredTokens.length === 0 ? (
        <div className="preline-card">
          <PrelineEmptyState
            title={search.trim() ? 'No API tokens match your search' : 'No admin API tokens minted'}
            description="Create scoped pat_agy_* bearer tokens for Terraform automation, FinOps pipelines, or CI scripts with strict RBAC roles and automatic expiration."
            actionLabel={search.trim() ? 'Clear Search' : canManage ? 'Mint API Token' : undefined}
            onAction={search.trim() ? () => setSearch('') : canManage ? openCreateDrawer : undefined}
          />
        </div>
      ) : (
        <section className="preline-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] border-collapse text-left text-xs">
              <thead>
                <tr>
                  <th className="ledger-th">Token Name &amp; Prefix</th>
                  <th className="ledger-th">Role &amp; BU Scope</th>
                  <th className="ledger-th">Scopes</th>
                  <th className="ledger-th">Expires / Last Used</th>
                  <th className="ledger-th">Status</th>
                  <th className="ledger-th text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filteredTokens.map((tk) => {
                  const isConfirming = confirmRevokeId === tk.tokenId;
                  return (
                    <tr
                      key={tk.tokenId}
                      data-testid={`admin-token-row-${tk.tokenId}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="max-w-[210px] px-3.5 py-2.5">
                        <p className="truncate font-semibold text-ink">{tk.name}</p>
                        <p className="mt-0.5 flex items-center gap-1 font-mono-tabular text-[11px] text-muted">
                          <KeyRound className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>{tk.tokenPrefix}…</span>
                        </p>
                      </td>
                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                        <span className="rounded-md bg-blue-1 px-2 py-0.5 text-[11px] font-medium text-blue-5">
                          {formatRoleLabel(tk.role)}
                        </span>
                        <p className="mt-0.5 text-[11px] text-muted">
                          {tk.buId ? buNameById.get(tk.buId) ?? tk.buId : 'Org-wide'}
                        </p>
                      </td>
                      <td className="max-w-[200px] px-3.5 py-2.5">
                        {tk.scopes.length > 0 ? (
                          <div className="flex flex-wrap gap-1">
                            {tk.scopes.slice(0, 3).map((s) => (
                              <span
                                key={s}
                                className="rounded border border-line bg-well px-1.5 py-0.5 font-mono-tabular text-[10px] text-mid"
                              >
                                {s}
                              </span>
                            ))}
                            {tk.scopes.length > 3 ? (
                              <span className="text-[10px] text-muted">
                                +{tk.scopes.length - 3}
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <span className="text-[11px] text-muted">Role default</span>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5 font-mono-tabular text-[11px] whitespace-nowrap">
                        <p className="text-ink">
                          {tk.expiresAt ? formatDateTime(tk.expiresAt) : 'Never expires'}
                        </p>
                        <p className="text-[10.5px] text-muted">
                          {tk.lastUsedAt ? `Used ${formatDateTime(tk.lastUsedAt)}` : 'Never used'}
                        </p>
                      </td>
                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                        <StatusTag
                          label={tk.status === 'active' ? 'ACTIVE' : 'REVOKED'}
                          tone={tk.status === 'active' ? 'healthy' : 'blocked'}
                          mono
                        />
                      </td>
                      <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                        {canManage && tk.status === 'active' ? (
                          isConfirming ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={revokingId === tk.tokenId}
                                onClick={() => void handleRevoke(tk)}
                                className="rounded-lg bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                              >
                                {revokingId === tk.tokenId ? 'Revoking…' : 'Confirm'}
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
                              data-testid={`revoke-admin-token-${tk.tokenId}`}
                              onClick={() => setConfirmRevokeId(tk.tokenId)}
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

      {/* Mint Admin API Token Drawer */}
      <SlideOverDrawer
        open={createOpen}
        onClose={() => !creating && setCreateOpen(false)}
        title="Mint Admin API Token (pat_agy_*)"
        subtitle="Programmatic bearer credential authenticated via SHA-256 hash verification with RBAC enforcement."
        testId="create-admin-token-drawer"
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
              form="create-admin-token-form"
              data-testid="btn-submit-admin-token"
              disabled={creating}
              className="ledger-btn-primary"
            >
              {creating ? 'Minting…' : 'Mint API Token'}
            </button>
          </>
        }
      >
        <form id="create-admin-token-form" onSubmit={handleCreateSubmit} className="space-y-4">
          {formError ? (
            <div
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked"
            >
              {formError}
            </div>
          ) : null}

          <div>
            <label htmlFor="pat-name" className="ledger-label">
              Token Name
            </label>
            <input
              id="pat-name"
              data-testid="pat-name"
              type="text"
              required
              minLength={2}
              maxLength={120}
              placeholder="e.g. terraform-finops-exporter"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="ledger-input"
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="pat-role" className="ledger-label">
                Assigned RBAC Role
              </label>
              <select
                id="pat-role"
                data-testid="pat-role"
                value={role}
                onChange={(e) => setRole(e.target.value as UserRole)}
                className="ledger-input"
              >
                {availableRoles.map((r) => (
                  <option key={r} value={r}>
                    {formatRoleLabel(r)}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="pat-expires" className="ledger-label">
                Expiration
              </label>
              <select
                id="pat-expires"
                data-testid="pat-expires"
                value={expiresInDays}
                onChange={(e) => setExpiresInDays(e.target.value)}
                className="ledger-input"
              >
                <option value="30">30 days</option>
                <option value="90">90 days (Recommended)</option>
                <option value="180">180 days</option>
                <option value="365">365 days</option>
                <option value="never">No expiration</option>
              </select>
            </div>
          </div>

          {!isBuAdmin && buOptions.length > 0 ? (
            <div>
              <label htmlFor="pat-bu" className="ledger-label">
                Business Unit Scope (Optional)
              </label>
              <select
                id="pat-bu"
                value={buId}
                onChange={(e) => setBuId(e.target.value)}
                className="ledger-input"
              >
                <option value="">Organization-wide</option>
                {buOptions.map((b) => (
                  <option key={b.buId} value={b.buId}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <div>
            <label htmlFor="pat-scopes" className="ledger-label">
              Optional Scope Tags (Comma-separated)
            </label>
            <input
              id="pat-scopes"
              data-testid="pat-scopes"
              type="text"
              placeholder="e.g. finops:read, budgets:write, users:read"
              value={scopesRaw}
              onChange={(e) => setScopesRaw(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
            <p className="ledger-hint">
              Leave blank to inherit all API endpoints permitted by the selected RBAC role.
            </p>
          </div>
        </form>
      </SlideOverDrawer>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Quarterly Access Certification Campaigns (`/api/v1/access-reviews`)
// ---------------------------------------------------------------------------

interface AccessReviewsPanelProps {
  userRole?: UserRole | null;
}

function getDefaultQuarterLabel(): string {
  const now = new Date();
  const q = Math.floor(now.getUTCMonth() / 3) + 1;
  return `${now.getUTCFullYear()}-Q${q}`;
}

function reviewCampaignBadge(status: AccessReviewCampaignStatus): {
  label: string;
  tone: 'healthy' | 'alert' | 'cobalt' | 'neutral';
} {
  switch (status) {
    case 'completed':
      return { label: 'COMPLETED', tone: 'healthy' };
    case 'in_progress':
      return { label: 'IN PROGRESS', tone: 'cobalt' };
    case 'open':
      return { label: 'OPEN', tone: 'alert' };
    case 'canceled':
      return { label: 'CANCELED', tone: 'neutral' };
  }
}

function reviewItemBadge(item: EnrichedAccessReviewItem): {
  label: string;
  tone: 'healthy' | 'alert' | 'blocked' | 'neutral';
} {
  switch (item.decision) {
    case 'certify':
      return { label: 'CERTIFIED', tone: 'healthy' };
    case 'downgrade':
      return {
        label: item.newRole ? `DEMOTED → ${formatRoleLabel(item.newRole)}` : 'DEMOTED',
        tone: 'alert',
      };
    case 'revoke':
      return { label: 'REVOKED', tone: 'blocked' };
    default:
      return { label: 'PENDING', tone: 'neutral' };
  }
}

export function AccessReviewsPanel({ userRole = null }: AccessReviewsPanelProps) {
  const { pushToast } = useToast();
  const isBuAdmin = userRole === 'bu_admin';
  const canWrite = !userRole || userRole === 'org_admin' || isBuAdmin;

  const [campaigns, setCampaigns] = useState<AccessReviewCampaign[]>([]);
  const [hierarchy, setHierarchy] = useState<HierarchyTreeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | AccessReviewCampaignStatus>('all');

  // Launch campaign drawer
  const [launchOpen, setLaunchOpen] = useState(false);
  const [campaignName, setCampaignName] = useState('');
  const [quarterLabel, setQuarterLabel] = useState(getDefaultQuarterLabel);
  const [scopeType, setScopeType] = useState<AccessReviewScopeType>(isBuAdmin ? 'bu' : 'org');
  const [scopeId, setScopeId] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);

  // Active review detail drawer (supports 1,000+ snapshotted items via search + pagination)
  const [activeReview, setActiveReview] = useState<EnrichedAccessReviewWithItems | null>(null);
  const [loadingReviewId, setLoadingReviewId] = useState<string | null>(null);
  const [itemSearch, setItemSearch] = useState('');
  const [itemFilter, setItemFilter] = useState<'all' | 'pending' | 'certify' | 'downgrade' | 'revoke'>('all');
  const [itemPage, setItemPage] = useState(1);
  const [decidingItemId, setDecidingItemId] = useState<string | null>(null);
  const [confirmRevokeItemId, setConfirmRevokeItemId] = useState<string | null>(null);

  const buOptions = useMemo(
    () => (hierarchy?.organizations?.[0]?.businessUnits ?? []).filter((b) => b.active),
    [hierarchy],
  );
  const teamOptions = useMemo(
    () =>
      buOptions.flatMap((b) =>
        b.teams.filter((t) => t.active).map((t) => ({ teamId: t.teamId, name: t.name, buName: b.name })),
      ),
    [buOptions],
  );

  const loadCampaigns = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listAccessReviews({ status: statusFilter });
      setCampaigns(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load access review campaigns');
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    void loadCampaigns();
  }, [loadCampaigns]);

  useEffect(() => {
    let active = true;
    getHierarchy({ includeUsers: false })
      .then((h) => {
        if (active && h) setHierarchy(h);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  function openLaunchDrawer() {
    const q = getDefaultQuarterLabel();
    setQuarterLabel(q);
    setCampaignName(`${q} Quarterly Access Certification`);
    setScopeType(isBuAdmin ? 'bu' : 'org');
    setScopeId(isBuAdmin ? buOptions[0]?.buId ?? '' : '');
    setDueDate('');
    setLaunchError(null);
    setLaunchOpen(true);
  }

  async function handleOpenReview(reviewId: string) {
    setLoadingReviewId(reviewId);
    setItemSearch('');
    setItemFilter('all');
    setItemPage(1);
    setConfirmRevokeItemId(null);
    try {
      const full = await getAccessReviewCampaign(reviewId);
      setActiveReview(full);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Unable to open access review',
        description: err instanceof Error ? err.message : 'Failed to load review items',
      });
    } finally {
      setLoadingReviewId(null);
    }
  }

  async function handleLaunchSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLaunchError(null);
    if (campaignName.trim().length < 2) {
      setLaunchError('Enter a campaign name.');
      return;
    }
    if ((scopeType === 'bu' || scopeType === 'team') && !scopeId) {
      setLaunchError(`Select a target ${scopeType === 'bu' ? 'Business Unit' : 'Team'}.`);
      return;
    }
    setLaunching(true);
    try {
      const created = await createAccessReviewCampaign({
        name: campaignName.trim(),
        quarterLabel: quarterLabel.trim() || getDefaultQuarterLabel(),
        scopeType,
        ...(scopeId ? { scopeId } : {}),
        dueDate: dueDate.trim() || null,
      });
      setLaunchOpen(false);
      setActiveReview(created);
      setItemSearch('');
      setItemFilter('all');
      setItemPage(1);
      pushToast({
        variant: 'success',
        title: `Launched "${created.name}"`,
        description: `Snapshotted ${pluralize(created.items.length, 'active user')} for access certification.`,
      });
      await loadCampaigns();
    } catch (err) {
      setLaunchError(err instanceof Error ? err.message : 'Unable to launch access review');
    } finally {
      setLaunching(false);
    }
  }

  async function handleDecideItem(
    item: EnrichedAccessReviewItem,
    decision: 'certify' | 'downgrade' | 'revoke',
  ) {
    if (!activeReview || !canWrite) return;
    setDecidingItemId(item.itemId);
    try {
      const res = await decideAccessReviewItem(activeReview.reviewId, item.itemId, {
        decision,
        ...(decision === 'downgrade' ? { newRole: 'developer' } : {}),
      });
      setConfirmRevokeItemId(null);
      if (res.review) {
        setActiveReview(res.review);
      } else {
        const refreshed = await getAccessReviewCampaign(activeReview.reviewId);
        setActiveReview(refreshed);
      }
      pushToast({
        variant: decision === 'revoke' ? 'warning' : 'success',
        title:
          decision === 'certify'
            ? `Certified ${item.displayName}`
            : decision === 'downgrade'
              ? `Demoted ${item.displayName} to Developer`
              : `Revoked ${item.displayName}`,
        description:
          decision === 'revoke'
            ? `Suspended user and revoked ${pluralize(res.revokedKeysCount ?? 0, 'key')} / ${pluralize(res.revokedDevicesCount ?? 0, 'device')}.`
            : 'Decision recorded in immutable Admin Audit trail.',
      });
      await loadCampaigns();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Certification decision failed',
        description: err instanceof Error ? err.message : 'Unable to record decision',
      });
    } finally {
      setDecidingItemId(null);
    }
  }

  const filteredItems = useMemo(() => {
    if (!activeReview) return [];
    const q = itemSearch.trim().toLowerCase();
    return activeReview.items.filter((it) => {
      if (itemFilter !== 'all' && it.decision !== itemFilter) return false;
      if (!q) return true;
      return `${it.displayName} ${it.userEmail} ${it.currentRole}`.toLowerCase().includes(q);
    });
  }, [activeReview, itemSearch, itemFilter]);

  const ITEMS_PER_PAGE = 25;
  const totalItemPages = Math.max(1, Math.ceil(filteredItems.length / ITEMS_PER_PAGE));
  const pagedItems = useMemo(
    () => filteredItems.slice((itemPage - 1) * ITEMS_PER_PAGE, itemPage * ITEMS_PER_PAGE),
    [filteredItems, itemPage],
  );

  return (
    <div className="space-y-4" data-testid="access-reviews-panel">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2">
          <select
            id="access-reviews-status-filter"
            aria-label="Filter access reviews by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | AccessReviewCampaignStatus)}
            className="ledger-input h-9 w-40 py-1 text-xs"
          >
            <option value="all">All Campaigns</option>
            <option value="open">Open</option>
            <option value="in_progress">In Progress</option>
            <option value="completed">Completed</option>
          </select>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadCampaigns()}
            className="ledger-btn-secondary h-9"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
          {canWrite ? (
            <button
              type="button"
              id="btn-launch-access-review"
              data-testid="btn-launch-access-review"
              onClick={openLaunchDrawer}
              className="ledger-btn-primary h-9"
            >
              <ClipboardCheck className="h-3.5 w-3.5" strokeWidth={1.8} />
              Launch Access Review
            </button>
          ) : null}
        </div>
      </div>

      {/* Campaigns List */}
      {error ? (
        <ErrorBanner message={error} onRetry={() => void loadCampaigns()} />
      ) : loading && campaigns.length === 0 ? (
        <LoadingLedger rows={4} />
      ) : campaigns.length === 0 ? (
        <div className="preline-card">
          <PrelineEmptyState
            title="No access certification campaigns yet"
            description="Launch a quarterly access review to snapshot active users, roles, keys, and enrolled devices, then Certify, Demote, or Revoke access with full audit trails."
            actionLabel={canWrite ? 'Launch Access Review' : undefined}
            onAction={canWrite ? openLaunchDrawer : undefined}
          />
        </div>
      ) : (
        <section className="preline-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] border-collapse text-left text-xs">
              <thead>
                <tr>
                  <th className="ledger-th">Campaign</th>
                  <th className="ledger-th">Scope</th>
                  <th className="ledger-th">Progress</th>
                  <th className="ledger-th">Due / Created</th>
                  <th className="ledger-th">Status</th>
                  <th className="ledger-th text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {campaigns.map((c) => {
                  const badge = reviewCampaignBadge(c.status);
                  const total = c.totalItems ?? 0;
                  const pending = c.pendingItems ?? 0;
                  const decided = Math.max(0, total - pending);
                  const pct = total > 0 ? Math.round((decided / total) * 100) : 100;
                  return (
                    <tr
                      key={c.reviewId}
                      data-testid={`access-review-row-${c.reviewId}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="px-3.5 py-3">
                        <p className="font-semibold text-ink">{c.name}</p>
                        <p className="mt-0.5 font-mono-tabular text-[11px] text-muted">
                          {c.quarterLabel} · by {c.createdBy}
                        </p>
                      </td>
                      <td className="px-3.5 py-3 whitespace-nowrap">
                        <span className="rounded-md border border-line bg-well px-2 py-0.5 font-mono-tabular text-[10.5px] uppercase text-mid">
                          {c.scopeType}
                        </span>
                        <span className="ml-1.5 font-mono-tabular text-[11px] text-muted">
                          {c.scopeId}
                        </span>
                      </td>
                      <td className="w-56 px-3.5 py-3">
                        <div className="flex items-center justify-between font-mono-tabular text-[11px]">
                          <span className="font-medium text-ink">
                            {decided}/{total} decided
                          </span>
                          <span className="text-muted">{pct}%</span>
                        </div>
                        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-well">
                          <div
                            className="h-full rounded-full bg-plot transition-all"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <p className="mt-1 font-mono-tabular text-[10px] text-muted">
                          {c.certifiedItems ?? 0} certified · {c.downgradedItems ?? 0} demoted ·{' '}
                          {c.revokedItems ?? 0} revoked
                        </p>
                      </td>
                      <td className="px-3.5 py-3 font-mono-tabular text-[11px] whitespace-nowrap">
                        <p className="text-ink">{c.dueDate ? `Due ${c.dueDate.slice(0, 10)}` : 'No due date'}</p>
                        <p className="text-[10.5px] text-muted">{formatDateTime(c.createdAt)}</p>
                      </td>
                      <td className="px-3.5 py-3 whitespace-nowrap">
                        <StatusTag label={badge.label} tone={badge.tone} mono />
                      </td>
                      <td className="px-3.5 py-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          data-testid={`open-access-review-${c.reviewId}`}
                          disabled={loadingReviewId === c.reviewId}
                          onClick={() => void handleOpenReview(c.reviewId)}
                          className="ledger-btn-secondary h-8 px-3 text-xs"
                        >
                          <ShieldCheck className="h-3.5 w-3.5 text-plot" aria-hidden="true" />
                          {loadingReviewId === c.reviewId ? 'Opening…' : 'Review Users'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Launch Access Review Drawer */}
      <SlideOverDrawer
        open={launchOpen}
        onClose={() => !launching && setLaunchOpen(false)}
        title="Launch Quarterly Access Review"
        subtitle="Snapshots active users, RBAC roles, monthly caps, keys, and enrolled devices in scope."
        testId="launch-access-review-drawer"
        footer={
          <>
            <button
              type="button"
              onClick={() => setLaunchOpen(false)}
              disabled={launching}
              className="ledger-btn-secondary"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="launch-access-review-form"
              data-testid="btn-submit-access-review"
              disabled={launching}
              className="ledger-btn-primary"
            >
              {launching ? 'Launching…' : 'Launch Campaign'}
            </button>
          </>
        }
      >
        <form id="launch-access-review-form" onSubmit={handleLaunchSubmit} className="space-y-4">
          {launchError ? (
            <div
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked"
            >
              {launchError}
            </div>
          ) : null}

          <div>
            <label htmlFor="ar-name" className="ledger-label">
              Campaign Name
            </label>
            <input
              id="ar-name"
              data-testid="ar-name"
              type="text"
              required
              minLength={2}
              maxLength={160}
              value={campaignName}
              onChange={(e) => setCampaignName(e.target.value)}
              className="ledger-input"
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="ar-quarter" className="ledger-label">
                Quarter Label
              </label>
              <input
                id="ar-quarter"
                data-testid="ar-quarter"
                type="text"
                placeholder="2026-Q4"
                value={quarterLabel}
                onChange={(e) => setQuarterLabel(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>

            <div>
              <label htmlFor="ar-due-date" className="ledger-label">
                Due Date (Optional)
              </label>
              <input
                id="ar-due-date"
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="ar-scope-type" className="ledger-label">
                Certification Scope
              </label>
              <select
                id="ar-scope-type"
                value={scopeType}
                onChange={(e) => {
                  const next = e.target.value as AccessReviewScopeType;
                  setScopeType(next);
                  if (next === 'bu') setScopeId(buOptions[0]?.buId ?? '');
                  else if (next === 'team') setScopeId(teamOptions[0]?.teamId ?? '');
                  else setScopeId('');
                }}
                className="ledger-input"
              >
                {!isBuAdmin ? <option value="org">Entire Organization</option> : null}
                <option value="bu">Business Unit</option>
                <option value="team">Team</option>
              </select>
            </div>

            {scopeType === 'bu' ? (
              <div>
                <label htmlFor="ar-scope-bu" className="ledger-label">
                  Business Unit
                </label>
                <select
                  id="ar-scope-bu"
                  required
                  value={scopeId}
                  onChange={(e) => setScopeId(e.target.value)}
                  className="ledger-input"
                >
                  <option value="">Select Business Unit…</option>
                  {buOptions.map((b) => (
                    <option key={b.buId} value={b.buId}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : scopeType === 'team' ? (
              <div>
                <label htmlFor="ar-scope-team" className="ledger-label">
                  Team
                </label>
                <select
                  id="ar-scope-team"
                  required
                  value={scopeId}
                  onChange={(e) => setScopeId(e.target.value)}
                  className="ledger-input"
                >
                  <option value="">Select Team…</option>
                  {teamOptions.map((t) => (
                    <option key={t.teamId} value={t.teamId}>
                      {t.buName} / {t.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
          </div>
        </form>
      </SlideOverDrawer>

      {/* Campaign Items Review Drawer */}
      <SlideOverDrawer
        open={activeReview !== null}
        onClose={() => setActiveReview(null)}
        title={activeReview ? activeReview.name : 'Access Review'}
        subtitle={
          activeReview
            ? `${activeReview.quarterLabel} · ${pluralize(activeReview.items.length, 'snapshotted user')} · Certify, Demote, or Revoke access`
            : undefined
        }
        widthClass="max-w-3xl"
        testId="access-review-detail-drawer"
      >
        {activeReview ? (
          <div className="space-y-4">
            {/* Compact Status Counters */}
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div className="rounded-lg border border-line bg-paper px-3 py-2">
                <p className="text-[10.5px] font-semibold uppercase tracking-wider text-muted">
                  Pending
                </p>
                <p className="mt-0.5 font-mono-tabular text-lg font-semibold text-ink">
                  {activeReview.items.filter((i) => i.decision === 'pending').length}
                </p>
              </div>
              <div className="rounded-lg border border-line bg-paper px-3 py-2">
                <p className="text-[10.5px] font-semibold uppercase tracking-wider text-muted">
                  Certified
                </p>
                <p className="mt-0.5 font-mono-tabular text-lg font-semibold text-positive">
                  {activeReview.items.filter((i) => i.decision === 'certify').length}
                </p>
              </div>
              <div className="rounded-lg border border-line bg-paper px-3 py-2">
                <p className="text-[10.5px] font-semibold uppercase tracking-wider text-muted">
                  Demoted
                </p>
                <p className="mt-0.5 font-mono-tabular text-lg font-semibold text-status-alert">
                  {activeReview.items.filter((i) => i.decision === 'downgrade').length}
                </p>
              </div>
              <div className="rounded-lg border border-line bg-paper px-3 py-2">
                <p className="text-[10.5px] font-semibold uppercase tracking-wider text-muted">
                  Revoked
                </p>
                <p className="mt-0.5 font-mono-tabular text-lg font-semibold text-status-blocked">
                  {activeReview.items.filter((i) => i.decision === 'revoke').length}
                </p>
              </div>
            </div>

            {/* Search & Decision Filter */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[200px]">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  placeholder="Search user name, email, or role…"
                  value={itemSearch}
                  onChange={(e) => {
                    setItemSearch(e.target.value);
                    setItemPage(1);
                  }}
                  className="preline-search-soft h-8.5 pl-8.5 text-xs"
                />
              </div>
              <select
                aria-label="Filter items by decision"
                value={itemFilter}
                onChange={(e) => {
                  setItemFilter(e.target.value as typeof itemFilter);
                  setItemPage(1);
                }}
                className="ledger-input h-8.5 w-36 py-1 text-xs"
              >
                <option value="all">All ({activeReview.items.length})</option>
                <option value="pending">Pending</option>
                <option value="certify">Certified</option>
                <option value="downgrade">Demoted</option>
                <option value="revoke">Revoked</option>
              </select>
            </div>

            {/* User Decision Ledger */}
            {pagedItems.length === 0 ? (
              <PrelineEmptyState
                title="No users match this filter"
                description="Clear search or status filters to inspect remaining review items."
              />
            ) : (
              <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card">
                {pagedItems.map((it) => {
                  const badge = reviewItemBadge(it);
                  const busy = decidingItemId === it.itemId;
                  const confirmingRevoke = confirmRevokeItemId === it.itemId;
                  return (
                    <div
                      key={it.itemId}
                      data-testid={`access-review-item-${it.itemId}`}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-surface-hover"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-xs font-semibold text-ink">
                            {it.displayName}
                          </span>
                          <span className="rounded bg-well px-1.5 py-0.5 text-[10.5px] font-medium text-mid">
                            {formatRoleLabel(it.currentRole)}
                          </span>
                          <StatusTag label={badge.label} tone={badge.tone} mono />
                        </div>
                        <p className="mt-0.5 truncate font-mono-tabular text-[11px] text-muted">
                          {it.userEmail} · {it.activeDeviceCount} dev · {it.activeKeyCount} key
                          {it.monthlyUncapped
                            ? ' · Uncapped'
                            : it.monthlyUsdLimit !== null && it.monthlyUsdLimit !== undefined
                              ? ` · ${formatCurrency(it.monthlyUsdLimit, 0)}/mo`
                              : ''}
                        </p>
                      </div>

                      {canWrite ? (
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            data-testid={`btn-certify-${it.itemId}`}
                            disabled={busy}
                            onClick={() => void handleDecideItem(it, 'certify')}
                            className="inline-flex items-center gap-1 rounded-lg border border-status-healthy-border bg-positive-soft/60 px-2.5 py-1 text-[11px] font-medium text-positive transition-colors hover:bg-positive-soft disabled:opacity-50"
                          >
                            <UserCheck className="h-3 w-3" aria-hidden="true" />
                            Certify
                          </button>

                          {it.currentRole !== 'developer' ? (
                            <button
                              type="button"
                              data-testid={`btn-demote-${it.itemId}`}
                              disabled={busy}
                              onClick={() => void handleDecideItem(it, 'downgrade')}
                              className="inline-flex items-center gap-1 rounded-lg border border-status-alert-border bg-status-alert-bg/50 px-2.5 py-1 text-[11px] font-medium text-status-alert transition-colors hover:bg-status-alert-bg disabled:opacity-50"
                            >
                              <UserMinus className="h-3 w-3" aria-hidden="true" />
                              Demote
                            </button>
                          ) : null}

                          {confirmingRevoke ? (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                data-testid={`btn-confirm-revoke-${it.itemId}`}
                                disabled={busy}
                                onClick={() => void handleDecideItem(it, 'revoke')}
                                className="rounded-lg bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                              >
                                {busy ? 'Revoking…' : 'Confirm Revoke'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmRevokeItemId(null)}
                                className="rounded-lg border border-line bg-card px-2 py-1 text-[11px] text-mid hover:bg-well"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              data-testid={`btn-revoke-${it.itemId}`}
                              disabled={busy}
                              onClick={() => setConfirmRevokeItemId(it.itemId)}
                              className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1 text-[11px] font-medium text-status-blocked transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg disabled:opacity-50"
                            >
                              <ShieldOff className="h-3 w-3" aria-hidden="true" />
                              Revoke
                            </button>
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}

            {filteredItems.length > ITEMS_PER_PAGE ? (
              <PaginationBar
                page={itemPage}
                pageSize={ITEMS_PER_PAGE}
                total={filteredItems.length}
                totalPages={totalItemPages}
                itemLabel="users"
                onPageChange={setItemPage}
              />
            ) : null}
          </div>
        ) : null}
      </SlideOverDrawer>
    </div>
  );
}
