import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ServiceAccount, ServiceAccountStatus } from '@agy/shared';
import { RefreshCw, Search, X } from 'lucide-react';
import {
  createServiceAccount,
  listServiceAccounts,
  revokeServiceAccount,
} from '../../api/client';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { formatDateTime, formatDisplayCurrency } from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { EmptyNote, LoadError, Skeleton } from '../ui/Page';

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

type WorkloadStatusFilter = 'all' | ServiceAccountStatus;

function parseStatus(raw: string | undefined): WorkloadStatusFilter {
  if (raw === 'revoked' || raw === 'all') return raw;
  return 'active';
}

export interface AccessWorkloadsViewProps {
  createOpen: boolean;
  onOpenCreate: () => void;
  onCloseCreate: () => void;
}

export function AccessWorkloadsView({
  createOpen,
  onOpenCreate,
  onCloseCreate,
}: AccessWorkloadsViewProps) {
  const { route, setParams } = useRoute();
  const { role, tree } = useSession();
  const { pushToast } = useToast();

  const canManage = !role || role === 'org_admin' || role === 'bu_admin';
  const urlQ = route.params.q ?? '';
  const statusFilter = parseStatus(route.params.status);

  const [searchInput, setSearchInput] = useState(urlQ);
  const debounceRef = useRef<number | null>(null);
  const [accounts, setAccounts] = useState<ServiceAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [workloadToRevoke, setWorkloadToRevoke] = useState<ServiceAccount | null>(null);
  const [revoking, setRevoking] = useState(false);

  // Create form state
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
    for (const org of tree?.organizations ?? []) {
      for (const bu of org.businessUnits) {
        for (const tm of bu.teams) {
          if (!tm.active) continue;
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
  }, [tree]);

  const teamLabelById = useMemo(
    () => new Map(teamOptions.map((t) => [t.teamId, `${t.buName} / ${t.teamName}`])),
    [teamOptions],
  );

  useEffect(() => {
    setSearchInput(urlQ);
  }, [urlQ]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    };
  }, []);

  // Reset create form when drawer opens
  useEffect(() => {
    if (!createOpen) return;
    setName('');
    setDescription('');
    setSelectedTeamId(teamOptions[0]?.teamId ?? '');
    setWifIssuer(WIF_ISSUER_PRESETS[0].issuer);
    setWifSubjectPattern('');
    setAllowedCidrsRaw('');
    setMonthlyUsdLimit('100');
    setFormError(null);
  }, [createOpen, teamOptions]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    listServiceAccounts({ status: statusFilter })
      .then((list) => {
        if (active) setAccounts(list);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load workloads.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [statusFilter, reloadTick]);

  const handleSearchChange = useCallback(
    (next: string) => {
      setSearchInput(next);
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      debounceRef.current = window.setTimeout(() => {
        setParams({ q: next.trim() || undefined }, { replace: true });
      }, 180);
    },
    [setParams],
  );

  const filteredAccounts = useMemo(() => {
    const q = urlQ.trim().toLowerCase();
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
  }, [accounts, urlQ, teamLabelById]);

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    if (trimmedName.length < 2) {
      setFormError('Enter a workload name with at least 2 characters.');
      return;
    }
    const targetTeam = teamOptions.find((t) => t.teamId === selectedTeamId);
    if (!targetTeam) {
      setFormError('Select the team that owns this workload.');
      return;
    }
    const parsedLimit = Number(monthlyUsdLimit);
    if (!Number.isFinite(parsedLimit) || parsedLimit < 0) {
      setFormError('Monthly budget cap must be zero or greater.');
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
      onCloseCreate();
      pushToast({
        variant: 'success',
        title: `Added workload "${trimmedName}"`,
        description: `Assigned to ${targetTeam.teamName} with a ${formatDisplayCurrency(parsedLimit)} monthly cap.`,
      });
      setReloadTick((t) => t + 1);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to add workload.');
    } finally {
      setCreating(false);
    }
  }

  async function handleConfirmRevoke() {
    if (!workloadToRevoke) return;
    const sa = workloadToRevoke;
    setRevoking(true);
    try {
      await revokeServiceAccount(sa.saId, 'admin_console_revocation');
      setWorkloadToRevoke(null);
      pushToast({
        variant: 'success',
        title: `Revoked "${sa.name}"`,
        description: 'Tokens presented by this workload will now be rejected.',
      });
      setReloadTick((t) => t + 1);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not revoke workload',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setRevoking(false);
    }
  }

  const activePreset = WIF_ISSUER_PRESETS.find((p) => p.issuer === wifIssuer.trim());

  return (
    <div className="space-y-5" data-testid="workload-identities-panel">
      <p className="max-w-[72ch] text-body text-mid">
        Keyless identities for automated pipelines such as GitHub Actions, Google Cloud Build, and
        GitLab CI, each with its own monthly budget cap.
      </p>

      {/* Filter bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              id="workloads-search-input"
              data-testid="workloads-search-input"
              aria-label="Search workloads by name, issuer, or subject"
              type="text"
              placeholder="Search name, issuer, subject…"
              value={searchInput}
              onChange={(e) => handleSearchChange(e.target.value)}
              className="preline-search-soft h-10 sm:h-9 pr-8 pl-8 text-small"
            />
            {searchInput ? (
              <button
                type="button"
                aria-label="Clear workload search"
                onClick={() => handleSearchChange('')}
                className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <select
            id="workloads-status-filter"
            aria-label="Filter workloads by status"
            value={statusFilter}
            onChange={(e) =>
              setParams(
                { status: e.target.value === 'active' ? undefined : e.target.value },
                { replace: true },
              )
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            <option value="active">Active workloads</option>
            <option value="revoked">Revoked</option>
            <option value="all">All statuses</option>
          </select>
        </div>

        <button
          type="button"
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

      {/* Table / Empty / Error */}
      {error ? (
        <LoadError
          what="Workloads"
          detail={error}
          onRetry={() => setReloadTick((t) => t + 1)}
        />
      ) : loading && accounts.length === 0 ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      ) : filteredAccounts.length === 0 ? (
        <EmptyNote
          title={
            urlQ.trim()
              ? 'No workloads match your search'
              : 'No workloads configured yet'
          }
          body="Add a workload identity to let CI pipelines call models with short-lived tokens and a monthly spend cap."
          action={
            urlQ.trim() ? (
              <button
                type="button"
                onClick={() => handleSearchChange('')}
                className="ledger-btn-secondary"
              >
                Clear search
              </button>
            ) : canManage ? (
              <button type="button" onClick={onOpenCreate} className="ledger-btn-secondary">
                Add workload
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-card">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[840px] border-collapse text-left text-body">
              <thead>
                <tr>
                  <th scope="col" className="ledger-th">Workload</th>
                  <th scope="col" className="ledger-th">Team</th>
                  <th scope="col" className="ledger-th">Issuer and subject</th>
                  <th scope="col" className="ledger-th">Allowed IPs</th>
                  <th scope="col" className="ledger-th text-right">Monthly cap</th>
                  <th scope="col" className="ledger-th">Last used</th>
                  <th scope="col" className="ledger-th text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filteredAccounts.map((sa) => (
                  <tr
                    key={sa.saId}
                    data-testid={`workload-row-${sa.saId}`}
                    className="transition-colors hover:bg-surface-hover"
                  >
                    <td className="max-w-[200px] px-3.5 py-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-ink">{sa.name}</span>
                        {sa.status === 'revoked' ? (
                          <StatusTag label="Revoked" tone="blocked" />
                        ) : null}
                      </div>
                      <p
                        className="truncate text-small text-muted"
                        title={sa.description ?? sa.saId}
                      >
                        {sa.description || sa.saId}
                      </p>
                    </td>
                    <td className="max-w-[170px] px-3.5 py-3 text-small text-mid">
                      <span
                        className="block truncate"
                        title={teamLabelById.get(sa.teamId) ?? sa.teamId}
                      >
                        {teamLabelById.get(sa.teamId) ?? sa.teamId}
                      </span>
                    </td>
                    <td className="max-w-[240px] px-3.5 py-3 font-code text-caption">
                      <p className="truncate text-ink" title={sa.wifIssuer}>
                        {sa.wifIssuer}
                      </p>
                      <p className="truncate text-muted" title={sa.wifSubjectPattern}>
                        {sa.wifSubjectPattern}
                      </p>
                    </td>
                    <td className="max-w-[160px] px-3.5 py-3 font-mono-tabular text-small text-mid">
                      {sa.allowedCidrs.length > 0 ? (
                        <span
                          className="block truncate"
                          title={sa.allowedCidrs.join(', ')}
                        >
                          {sa.allowedCidrs.slice(0, 2).join(', ')}
                          {sa.allowedCidrs.length > 2
                            ? ` +${sa.allowedCidrs.length - 2}`
                            : ''}
                        </span>
                      ) : (
                        <span className="text-muted">Any address</span>
                      )}
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular font-semibold text-ink whitespace-nowrap">
                      {formatDisplayCurrency(sa.monthlyUsdLimit)}
                    </td>
                    <td className="px-3.5 py-3 font-mono-tabular text-small text-mid whitespace-nowrap">
                      {sa.lastUsedAt ? formatDateTime(sa.lastUsedAt) : 'Not used yet'}
                    </td>
                    <td className="px-3.5 py-3 text-right whitespace-nowrap">
                      {canManage && sa.status === 'active' ? (
                        <button
                          type="button"
                          data-testid={`revoke-workload-${sa.saId}`}
                          onClick={() => setWorkloadToRevoke(sa)}
                          className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small text-status-blocked"
                        >
                          Revoke
                        </button>
                      ) : (
                        <span className="text-small text-muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Add Workload Drawer */}
      <SlideOverDrawer
        open={createOpen}
        onClose={() => !creating && onCloseCreate()}
        title="Add workload"
        subtitle="Register a keyless CI/CD identity with an OIDC issuer, subject rule, and monthly spend cap."
        testId="create-workload-identity-drawer"
        footer={
          <>
            <button
              type="button"
              onClick={onCloseCreate}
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
              {creating ? 'Adding…' : 'Add workload'}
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
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
            >
              {formError}
            </div>
          ) : null}

          <div>
            <label htmlFor="wi-name" className="ledger-label">
              Workload name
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
              Description (optional)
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
                Owning team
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
                Monthly budget cap (USD)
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

          <div className="space-y-3 border-t border-line pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="wi-issuer" className="ledger-label mb-0">
                OIDC issuer URL
              </label>
              <div className="flex flex-wrap gap-1.5">
                {WIF_ISSUER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`wi-preset-${preset.id}`}
                    onClick={() => setWifIssuer(preset.issuer)}
                    className={`rounded-md border px-2 py-1 text-caption font-medium transition-colors ${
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
              className="ledger-input font-code"
            />

            <div>
              <label htmlFor="wi-subject-pattern" className="ledger-label">
                Subject pattern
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
                className="ledger-input font-code"
              />
              <p className="ledger-hint">
                Exact subject or wildcard matched against the signed OIDC <code>sub</code> claim.
              </p>
            </div>
          </div>

          <div>
            <label htmlFor="wi-allowed-cidrs" className="ledger-label">
              Allowed IP ranges (optional)
            </label>
            <input
              id="wi-allowed-cidrs"
              data-testid="wi-allowed-cidrs"
              type="text"
              placeholder="e.g. 34.120.0.0/16, 140.82.112.0/20"
              value={allowedCidrsRaw}
              onChange={(e) => setAllowedCidrsRaw(e.target.value)}
              className="ledger-input font-code"
            />
            <p className="ledger-hint">
              Comma-separated CIDR blocks. Leave blank to accept requests from any IP address.
            </p>
          </div>
        </form>
      </SlideOverDrawer>

      {/* Revoke confirmation dialog */}
      {workloadToRevoke ? (
        <Dialog
          title={`Revoke "${workloadToRevoke.name}"?`}
          busy={revoking}
          onClose={() => setWorkloadToRevoke(null)}
          testId="revoke-workload-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={revoking}
                onClick={() => setWorkloadToRevoke(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid={`confirm-revoke-workload-${workloadToRevoke.saId}`}
                disabled={revoking}
                onClick={() => void handleConfirmRevoke()}
                className="ledger-btn-danger"
              >
                {revoking ? 'Revoking…' : 'Revoke workload'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            Any pipeline authenticating as{' '}
            <strong className="font-semibold text-ink">{workloadToRevoke.name}</strong> will be
            rejected immediately.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
