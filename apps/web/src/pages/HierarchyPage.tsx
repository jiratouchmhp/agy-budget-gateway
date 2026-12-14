import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BudgetStatus,
  BusinessUnitNode,
  HierarchyTreeResponse,
  ModelCatalogEntry,
  OrgNode,
  ScopeType,
  TeamNode,
  UserNode,
  UserRole,
} from '@agy/shared';
import {
  Building2,
  ChevronDown,
  ChevronRight,
  Edit3,
  PieChart,
  RefreshCw,
  Search,
  SlidersHorizontal,
  UserMinus,
  UserPlus,
  Users,
  Zap,
} from 'lucide-react';
import { getHierarchy, getModels, revokeUser, updateUser } from '../api/client';
import { BudgetBar } from '../components/BudgetBar';
import { CreateEntityDrawer, type EntityDrawerState } from '../components/CreateEntityDrawer';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { PolicyDrawer, type PolicyTarget } from '../components/PolicyDrawer';
import { BudgetStatusTag, UserStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { TopUpDrawer, type TopUpDrawerTarget } from '../components/TopUpDrawer';
import { formatCurrency, formatPercent, formatRoleLabel } from '../utils/format';

type StatusFilter = 'all' | BudgetStatus;

interface HierarchyPageProps {
  initialStatusFilter?: StatusFilter;
  userRole?: UserRole | null;
  userTeamId?: string | null;
  operatorEmail?: string | null;
  onInspectUsage?: (scopeType: ScopeType, scopeId: string) => void;
}

export function HierarchyPage({
  initialStatusFilter = 'all',
  userRole = null,
  userTeamId = null,
  operatorEmail = null,
  onInspectUsage,
}: HierarchyPageProps) {
  const isAdmin = !userRole || userRole === 'org_admin' || userRole === 'bu_admin';
  const isTeamManager = userRole === 'team_manager';
  const canEditTeamOrMember = (teamId: string) =>
    isAdmin || (isTeamManager && Boolean(userTeamId) && teamId === userTeamId);
  const canEditAnyRow = isAdmin || isTeamManager || Boolean(onInspectUsage);
  const canInspectScope = (scopeType: ScopeType, teamId?: string) =>
    Boolean(onInspectUsage) &&
    (!isTeamManager || ((scopeType === 'team' || scopeType === 'user') && Boolean(userTeamId) && teamId === userTeamId));
  const { pushToast } = useToast();
  const [tree, setTree] = useState<HierarchyTreeResponse | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(initialStatusFilter);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  // Slide-over drawers
  const [policyTarget, setPolicyTarget] = useState<PolicyTarget | null>(null);
  const [entityDrawer, setEntityDrawer] = useState<EntityDrawerState>(null);
  const [topUpTarget, setTopUpTarget] = useState<TopUpDrawerTarget | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  useEffect(() => {
    setStatusFilter(initialStatusFilter);
  }, [initialStatusFilter]);

  const loadData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const [h, m] = await Promise.all([getHierarchy(), getModels().catch(() => [])]);
      setTree(h);
      setModels(m);
      setExpanded((prev) => {
        if (Object.keys(prev).length > 0) return prev;
        const init: Record<string, boolean> = {};
        for (const org of h.organizations) {
          init[`org:${org.orgId}`] = true;
          for (const bu of org.businessUnits) {
            init[`bu:${bu.buId}`] = true;
            for (const team of bu.teams) {
              init[`team:${team.teamId}`] = true;
            }
          }
        }
        return init;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load hierarchy tree');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  function toggleNode(key: string) {
    setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function setAllExpanded(open: boolean) {
    if (!tree) return;
    const next: Record<string, boolean> = {};
    for (const org of tree.organizations) {
      next[`org:${org.orgId}`] = open;
      for (const bu of org.businessUnits) {
        next[`bu:${bu.buId}`] = open;
        for (const team of bu.teams) {
          next[`team:${team.teamId}`] = open;
        }
      }
    }
    setExpanded(next);
  }

  async function handleSuspendOrOffboard(user: UserNode) {
    setBusyUserId(user.userId);
    try {
      if (user.userStatus === 'active') {
        const res = await revokeUser(user.userId, {
          reason: 'Suspended & keys revoked from Budget Hierarchy Ops console',
          offboard: true,
        });
        pushToast({
          variant: 'warning',
          title: `Offboarded ${user.displayName}`,
          description: `Revoked ${res.revokedKeysCount} active virtual key(s) immediately.`,
        });
      } else {
        await updateUser(user.userId, { status: 'active' });
        pushToast({
          variant: 'success',
          title: `Reactivated ${user.displayName}`,
          description: 'Account status restored to active.',
        });
      }
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'User status update failed',
        description: err instanceof Error ? err.message : 'Unable to update user',
      });
    } finally {
      setBusyUserId(null);
    }
  }

  // Recursive filtering preserving parent lineage when any descendant matches
  const filteredOrgs = useMemo(() => {
    if (!tree) return [];
    const q = search.trim().toLowerCase();

    const matchesFilter = (status: BudgetStatus, texts: Array<string | null | undefined>) => {
      const statusOk = statusFilter === 'all' || status === statusFilter;
      const queryOk =
        !q || texts.some((t) => typeof t === 'string' && t.toLowerCase().includes(q));
      return statusOk && queryOk;
    };

    const filterTeam = (team: TeamNode): TeamNode | null => {
      const teamMatches = matchesFilter(team.status, [
        team.name,
        team.teamId,
        team.managerEmail,
      ]);
      const matchedUsers = team.users.filter((u) =>
        matchesFilter(u.status, [u.displayName, u.email, u.userId, u.role]),
      );
      if (teamMatches && !q && statusFilter === 'all') {
        return team;
      }
      if (matchedUsers.length > 0) {
        return { ...team, users: matchedUsers };
      }
      if (teamMatches) {
        return { ...team, users: statusFilter === 'all' && !q ? team.users : matchedUsers };
      }
      return null;
    };

    const filterBu = (bu: BusinessUnitNode): BusinessUnitNode | null => {
      const buMatches = matchesFilter(bu.status, [
        bu.name,
        bu.buId,
        bu.costCenter,
        bu.buAdminEmail,
      ]);
      const matchedTeams = bu.teams
        .map(filterTeam)
        .filter((t): t is TeamNode => t !== null);
      if (buMatches && !q && statusFilter === 'all') return bu;
      if (matchedTeams.length > 0) return { ...bu, teams: matchedTeams };
      if (buMatches) return { ...bu, teams: matchedTeams };
      return null;
    };

    return tree.organizations
      .map((org): OrgNode | null => {
        const orgMatches = matchesFilter(org.status, [org.name, org.orgId, org.costCenter]);
        const matchedBUs = org.businessUnits
          .map(filterBu)
          .filter((b): b is BusinessUnitNode => b !== null);
        if (orgMatches && !q && statusFilter === 'all') return org;
        if (matchedBUs.length > 0) return { ...org, businessUnits: matchedBUs };
        if (orgMatches) return { ...org, businessUnits: matchedBUs };
        return null;
      })
      .filter((o): o is OrgNode => o !== null);
  }, [tree, search, statusFilter]);

  if (loading && !tree) return <LoadingLedger rows={8} />;
  if (error && !tree) return <ErrorBanner message={error} onRetry={() => void loadData(false)} />;
  if (!tree) return null;

  const primaryOrgId = tree.organizations[0]?.orgId ?? 'org-enterprise';

  const filterOptions: Array<{ id: StatusFilter; label: string; count?: number }> = [
    { id: 'all', label: 'All Scopes' },
    { id: 'alert', label: 'Alert', count: tree.totals.alertCount },
    { id: 'downgraded', label: 'Downgraded', count: tree.totals.downgradedCount },
    { id: 'blocked', label: 'Blocked', count: tree.totals.blockedCount },
  ];

  return (
    <div className="space-y-5" data-testid="hierarchy-page">
      {/* Operations CRUD & Filter Toolbar */}
      <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted" />
            <input
              id="hierarchy-search-input"
              data-testid="hierarchy-search-input"
              type="text"
              placeholder="Search BU, team, engineer…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="ledger-input py-1.5 pl-8.5 text-xs"
            />
          </div>

          <div
            role="group"
            aria-label="Filter by budget status"
            className="inline-flex rounded-lg border border-border bg-surface-subtle p-0.5"
          >
            {filterOptions.map((opt) => (
              <button
                key={opt.id}
                type="button"
                id={`hierarchy-filter-${opt.id}`}
                data-testid={`hierarchy-filter-${opt.id}`}
                onClick={() => setStatusFilter(opt.id)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  statusFilter === opt.id
                    ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                    : 'text-ink-secondary hover:text-ink-primary'
                }`}
              >
                {opt.label}
                {opt.count !== undefined && opt.count > 0 ? (
                  <span className="ml-1.5 font-mono-tabular text-[10.5px] text-ink-muted">
                    {opt.count}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        </div>

        {/* Ops Provisioning Buttons (org_admin / bu_admin only) */}
        {isAdmin ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              id="btn-new-bu"
              data-testid="btn-new-bu"
              onClick={() => setEntityDrawer({ kind: 'bu', defaultOrgId: primaryOrgId })}
              className="ledger-btn-secondary"
            >
              <Building2 className="h-3.5 w-3.5 text-ink-secondary" />
              + New Business Unit
            </button>
            <button
              type="button"
              id="btn-new-team"
              data-testid="btn-new-team"
              onClick={() => setEntityDrawer({ kind: 'team', defaultOrgId: primaryOrgId })}
              className="ledger-btn-secondary"
            >
              <Users className="h-3.5 w-3.5 text-ink-secondary" />
              + New Team
            </button>
            <button
              type="button"
              id="btn-provision-user"
              data-testid="btn-provision-user"
              onClick={() => setEntityDrawer({ kind: 'user', defaultOrgId: primaryOrgId })}
              className="ledger-btn-primary"
            >
              <UserPlus className="h-3.5 w-3.5" />
              + Provision User
            </button>
          </div>
        ) : null}
      </div>

      {/* Expandable Financial Ledger Tree Table */}
      <section className="ledger-surface overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle/50 px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-3 text-ink-secondary">
            <span>
              <strong className="font-mono-tabular text-ink-primary">
                {tree.totals.activeUsers}
              </strong>{' '}
              active users
            </span>
            <span className="text-border-strong">·</span>
            <span className="font-mono-tabular text-status-healthy">
              {tree.totals.healthyCount} healthy
            </span>
            <span className="font-mono-tabular text-status-alert">
              {tree.totals.alertCount} alert
            </span>
            <span className="font-mono-tabular text-status-downgraded">
              {tree.totals.downgradedCount} downgraded
            </span>
            <span className="font-mono-tabular text-status-blocked">
              {tree.totals.blockedCount} blocked
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              id="hierarchy-expand-all"
              onClick={() => setAllExpanded(true)}
              className="text-[11.5px] font-medium text-ink-secondary hover:text-ink-primary"
            >
              Expand all
            </button>
            <span className="text-border-strong">·</span>
            <button
              type="button"
              id="hierarchy-collapse-all"
              onClick={() => setAllExpanded(false)}
              className="text-[11.5px] font-medium text-ink-secondary hover:text-ink-primary"
            >
              Collapse all
            </button>
            <button
              type="button"
              id="hierarchy-refresh-btn"
              onClick={() => void loadData(true)}
              aria-label="Refresh hierarchy"
              className="ml-1 rounded p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink-primary"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {filteredOrgs.length === 0 ? (
          <EmptyState
            title="No matching hierarchy scopes"
            description="Adjust your search query or status filter to inspect other business units, teams, or developers."
            action={
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setStatusFilter('all');
                }}
                className="ledger-btn-secondary"
              >
                Clear filters
              </button>
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] border-collapse text-left text-xs">
              <thead>
                <tr>
                  <th className="ledger-th w-[32%]">Organization / BU / Team / User</th>
                  <th className="ledger-th w-[26%]">Monthly Utilization (70/85/90/100%)</th>
                  <th className="ledger-th w-[11%]">Daily Cap</th>
                  <th className="ledger-th w-[12%]">Status</th>
                  {canEditAnyRow ? (
                    <th className="ledger-th w-[19%] text-right">Ops Actions</th>
                  ) : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {filteredOrgs.map((org) => {
                  const orgKey = `org:${org.orgId}`;
                  const orgOpen = expanded[orgKey] ?? true;

                  return (
                    <React.Fragment key={org.orgId}>
                      {/* ORG ROW */}
                      <tr
                        data-testid={`row-org-${org.orgId}`}
                        className="bg-surface-subtle/35 transition-colors hover:bg-surface-hover"
                      >
                        <td className="px-3 py-3">
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => toggleNode(orgKey)}
                              aria-label={`Toggle ${org.name}`}
                              className="rounded p-0.5 text-ink-muted hover:bg-surface-subtle hover:text-ink-primary"
                            >
                              {orgOpen ? (
                                <ChevronDown className="h-4 w-4" />
                              ) : (
                                <ChevronRight className="h-4 w-4" />
                              )}
                            </button>
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-ink-primary">{org.name}</span>
                                <span className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono-tabular text-[10px] font-medium text-ink-muted uppercase">
                                  ORG
                                </span>
                              </div>
                              <p className="font-mono-tabular text-[11px] text-ink-muted">
                                {org.buCount} BUs · {org.teamCount} teams · {org.userCount} users
                                {org.costCenter ? ` · ${org.costCenter}` : ''}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="px-3.5 py-3">
                          <UtilizationCell
                            spend={org.monthlySpendUsd}
                            effectiveLimit={org.effectiveLimitUsd}
                            activeTopup={org.activeTopupUsd}
                            pct={org.utilizationPct}
                            status={org.status}
                            policy={org.policy}
                          />
                        </td>
                        <td className="px-3.5 py-3 font-mono-tabular text-ink-muted">—</td>
                        <td className="px-3.5 py-3">
                          <BudgetStatusTag status={org.status} />
                        </td>
                        {canEditAnyRow ? (
                          <td className="px-3.5 py-3 text-right">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              {canInspectScope('org') ? (
                                <button
                                  type="button"
                                  title={`Inspect token & cost analytics for ${org.name}`}
                                  onClick={() => onInspectUsage?.('org', org.orgId)}
                                  className="ledger-btn-secondary h-7 px-2 py-0 text-[11px]"
                                >
                                  <PieChart className="h-3 w-3 text-accent" />
                                  Usage
                                </button>
                              ) : null}
                              {isAdmin ? (
                                <button
                                  type="button"
                                  id={`edit-budget-org-${org.orgId}`}
                                  data-testid={`edit-budget-org-${org.orgId}`}
                                  onClick={() =>
                                    setPolicyTarget({
                                      scopeType: 'org',
                                      scopeId: org.orgId,
                                      scopeName: org.name,
                                      policy: org.policy,
                                      monthlySpendUsd: org.monthlySpendUsd,
                                      activeTopupUsd: org.activeTopupUsd,
                                    })
                                  }
                                  className="ledger-btn-secondary h-7 px-2.5 py-0 text-[11.5px]"
                                >
                                  <SlidersHorizontal className="h-3 w-3" />
                                  Edit Budget
                                </button>
                              ) : null}
                              {!canInspectScope('org') && !isAdmin ? (
                                <span className="text-[11px] text-ink-muted">—</span>
                              ) : null}
                            </div>
                          </td>
                        ) : null}
                      </tr>

                      {/* BUSINESS UNITS */}
                      {orgOpen
                        ? org.businessUnits.map((bu) => {
                            const buKey = `bu:${bu.buId}`;
                            const buOpen = expanded[buKey] ?? true;

                            return (
                              <React.Fragment key={bu.buId}>
                                <tr
                                  data-testid={`row-bu-${bu.buId}`}
                                  className="transition-colors hover:bg-surface-hover"
                                >
                                  <td className="py-3 pr-3 pl-6">
                                    <div className="flex items-center gap-2">
                                      <button
                                        type="button"
                                        onClick={() => toggleNode(buKey)}
                                        aria-label={`Toggle ${bu.name}`}
                                        className="rounded p-0.5 text-ink-muted hover:bg-surface-subtle hover:text-ink-primary"
                                      >
                                        {buOpen ? (
                                          <ChevronDown className="h-3.5 w-3.5" />
                                        ) : (
                                          <ChevronRight className="h-3.5 w-3.5" />
                                        )}
                                      </button>
                                      <div className="min-w-0">
                                        <div className="flex items-center gap-2">
                                          <span className="font-semibold text-ink-primary">
                                            {bu.name}
                                          </span>
                                          <span className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono-tabular text-[10px] font-medium text-ink-muted uppercase">
                                            BU
                                          </span>
                                        </div>
                                        <p className="font-mono-tabular text-[11px] text-ink-muted">
                                          {bu.costCenter ?? bu.buId} · {bu.teamCount} teams ·{' '}
                                          {bu.userCount} users
                                        </p>
                                      </div>
                                    </div>
                                  </td>
                                  <td className="px-3.5 py-3">
                                    <UtilizationCell
                                      spend={bu.monthlySpendUsd}
                                      effectiveLimit={bu.effectiveLimitUsd}
                                      activeTopup={bu.activeTopupUsd}
                                      pct={bu.utilizationPct}
                                      status={bu.status}
                                      policy={bu.policy}
                                    />
                                  </td>
                                  <td className="px-3.5 py-3 font-mono-tabular text-ink-muted">
                                    —
                                  </td>
                                  <td className="px-3.5 py-3">
                                    <BudgetStatusTag status={bu.status} />
                                  </td>
                                  {canEditAnyRow ? (
                                    <td className="px-3.5 py-3 text-right">
                                      <div className="inline-flex items-center justify-end gap-1.5">
                                        {canInspectScope('bu') ? (
                                          <button
                                            type="button"
                                            title={`Inspect token & cost analytics for ${bu.name}`}
                                            onClick={() => onInspectUsage?.('bu', bu.buId)}
                                            className="ledger-btn-secondary h-7 px-2 py-0 text-[11px]"
                                          >
                                            <PieChart className="h-3 w-3 text-accent" />
                                            Usage
                                          </button>
                                        ) : null}
                                        {isAdmin ? (
                                          <>
                                            <button
                                              type="button"
                                              id={`edit-budget-bu-${bu.buId}`}
                                              data-testid={`edit-budget-bu-${bu.buId}`}
                                              onClick={() =>
                                                setPolicyTarget({
                                                  scopeType: 'bu',
                                                  scopeId: bu.buId,
                                                  scopeName: bu.name,
                                                  policy: bu.policy,
                                                  monthlySpendUsd: bu.monthlySpendUsd,
                                                  activeTopupUsd: bu.activeTopupUsd,
                                                })
                                              }
                                              className="ledger-btn-secondary h-7 px-2.5 py-0 text-[11.5px]"
                                            >
                                              <SlidersHorizontal className="h-3 w-3" />
                                              Budget
                                            </button>
                                            <button
                                              type="button"
                                              id={`topup-bu-${bu.buId}`}
                                              title="Emergency Ops Top-Up"
                                              onClick={() =>
                                                setTopUpTarget({
                                                  mode: 'emergency',
                                                  scopeType: 'bu',
                                                  scopeId: bu.buId,
                                                  scopeName: bu.name,
                                                })
                                              }
                                              className="ledger-btn-secondary h-7 px-2.5 py-0 text-[11.5px] text-accent"
                                            >
                                              <Zap className="h-3 w-3" />
                                              Top-Up
                                            </button>
                                          </>
                                        ) : null}
                                        {!canInspectScope('bu') && !isAdmin ? (
                                          <span className="text-[11px] text-ink-muted">—</span>
                                        ) : null}
                                      </div>
                                    </td>
                                  ) : null}
                                </tr>

                                {/* TEAMS */}
                                {buOpen
                                  ? bu.teams.map((team) => {
                                      const teamKey = `team:${team.teamId}`;
                                      const teamOpen = expanded[teamKey] ?? true;

                                      return (
                                        <React.Fragment key={team.teamId}>
                                          <tr
                                            data-testid={`row-team-${team.teamId}`}
                                            className="transition-colors hover:bg-surface-hover"
                                          >
                                            <td className="py-2.5 pr-3 pl-10">
                                              <div className="flex items-center gap-2 border-l border-border pl-2.5">
                                                <button
                                                  type="button"
                                                  onClick={() => toggleNode(teamKey)}
                                                  aria-label={`Toggle ${team.name}`}
                                                  className="rounded p-0.5 text-ink-muted hover:bg-surface-subtle hover:text-ink-primary"
                                                >
                                                  {teamOpen ? (
                                                    <ChevronDown className="h-3.5 w-3.5" />
                                                  ) : (
                                                    <ChevronRight className="h-3.5 w-3.5" />
                                                  )}
                                                </button>
                                                <div className="min-w-0">
                                                  <div className="flex items-center gap-2">
                                                    <span className="font-medium text-ink-primary">
                                                      {team.name}
                                                    </span>
                                                    <span className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono-tabular text-[10px] text-ink-muted uppercase">
                                                      TEAM
                                                    </span>
                                                  </div>
                                                  <p className="truncate font-mono-tabular text-[11px] text-ink-muted">
                                                    Mgr: {team.managerEmail} · {team.userCount}{' '}
                                                    members
                                                  </p>
                                                </div>
                                              </div>
                                            </td>
                                            <td className="px-3.5 py-2.5">
                                              <UtilizationCell
                                                spend={team.monthlySpendUsd}
                                                effectiveLimit={team.effectiveLimitUsd}
                                                activeTopup={team.activeTopupUsd}
                                                pct={team.utilizationPct}
                                                status={team.status}
                                                policy={team.policy}
                                              />
                                            </td>
                                            <td className="px-3.5 py-2.5 font-mono-tabular text-ink-muted">
                                              —
                                            </td>
                                            <td className="px-3.5 py-2.5">
                                              <BudgetStatusTag status={team.status} />
                                            </td>
                                            {canEditAnyRow ? (
                                              <td className="px-3.5 py-2.5 text-right">
                                                <div className="inline-flex items-center justify-end gap-1.5">
                                                  {canInspectScope('team', team.teamId) ? (
                                                    <button
                                                      type="button"
                                                      title={`Inspect token & cost analytics for ${team.name}`}
                                                      onClick={() => onInspectUsage?.('team', team.teamId)}
                                                      className="ledger-btn-secondary h-7 px-2 py-0 text-[11px]"
                                                    >
                                                      <PieChart className="h-3 w-3 text-accent" />
                                                      Usage
                                                    </button>
                                                  ) : null}
                                                  {canEditTeamOrMember(team.teamId) ? (
                                                    <>
                                                      <button
                                                        type="button"
                                                        id={`edit-budget-team-${team.teamId}`}
                                                        data-testid={`edit-budget-team-${team.teamId}`}
                                                        onClick={() =>
                                                          setPolicyTarget({
                                                            scopeType: 'team',
                                                            scopeId: team.teamId,
                                                            scopeName: team.name,
                                                            policy: team.policy,
                                                            monthlySpendUsd: team.monthlySpendUsd,
                                                            activeTopupUsd: team.activeTopupUsd,
                                                          })
                                                        }
                                                        className="ledger-btn-secondary h-7 px-2.5 py-0 text-[11.5px]"
                                                      >
                                                        <SlidersHorizontal className="h-3 w-3" />
                                                        Budget
                                                      </button>
                                                      {isAdmin ? (
                                                        <button
                                                          type="button"
                                                          id={`topup-team-${team.teamId}`}
                                                          onClick={() =>
                                                            setTopUpTarget({
                                                              mode: 'emergency',
                                                              scopeType: 'team',
                                                              scopeId: team.teamId,
                                                              scopeName: team.name,
                                                            })
                                                          }
                                                          className="ledger-btn-secondary h-7 px-2.5 py-0 text-[11.5px] text-accent"
                                                        >
                                                          <Zap className="h-3 w-3" />
                                                          Top-Up
                                                        </button>
                                                      ) : null}
                                                    </>
                                                  ) : null}
                                                  {!canInspectScope('team', team.teamId) &&
                                                  !canEditTeamOrMember(team.teamId) ? (
                                                    <span className="text-[11px] text-ink-muted">—</span>
                                                  ) : null}
                                                </div>
                                              </td>
                                            ) : null}
                                          </tr>

                                          {/* USERS */}
                                          {teamOpen
                                            ? team.users.map((user) => (
                                                <tr
                                                  key={user.userId}
                                                  data-testid={`row-user-${user.userId}`}
                                                  className={`transition-colors hover:bg-surface-hover ${
                                                    user.userStatus !== 'active' ? 'opacity-70' : ''
                                                  }`}
                                                >
                                                  <td className="py-2.5 pr-3 pl-14">
                                                    <div className="border-l border-border pl-3">
                                                      <div className="flex flex-wrap items-center gap-1.5">
                                                        <span className="font-medium text-ink-primary">
                                                          {user.displayName}
                                                        </span>
                                                        <span className="text-[11px] text-ink-muted">
                                                          · {formatRoleLabel(user.role)}
                                                        </span>
                                                        {user.userStatus !== 'active' ? (
                                                          <UserStatusTag status={user.userStatus} />
                                                        ) : null}
                                                      </div>
                                                      <p className="truncate font-mono-tabular text-[11px] text-ink-muted">
                                                        {user.email} · {user.activeKeyCount} active
                                                        key{user.activeKeyCount === 1 ? '' : 's'}
                                                      </p>
                                                    </div>
                                                  </td>
                                                  <td className="px-3.5 py-2.5">
                                                    <UtilizationCell
                                                      spend={user.monthlySpendUsd}
                                                      effectiveLimit={user.effectiveLimitUsd}
                                                      activeTopup={user.activeTopupUsd}
                                                      pct={user.utilizationPct}
                                                      status={user.status}
                                                      policy={user.policy}
                                                    />
                                                  </td>
                                                  <td className="px-3.5 py-2.5 font-mono-tabular">
                                                    {user.dailyLimitUsd !== null ? (
                                                      <div>
                                                        <span className="text-ink-primary">
                                                          {formatCurrency(user.dailySpendUsd, 2)}
                                                        </span>
                                                        <span className="text-ink-muted">
                                                          {' '}
                                                          / {formatCurrency(user.dailyLimitUsd, 0)}
                                                        </span>
                                                        {user.dailyUtilizationPct !== null ? (
                                                          <p className="text-[10.5px] text-ink-muted">
                                                            {formatPercent(user.dailyUtilizationPct)}{' '}
                                                            today
                                                          </p>
                                                        ) : null}
                                                      </div>
                                                    ) : (
                                                      <span className="text-ink-muted">Uncapped</span>
                                                    )}
                                                  </td>
                                                  <td className="px-3.5 py-2.5">
                                                    <BudgetStatusTag status={user.status} />
                                                  </td>
                                                  {canEditAnyRow ? (
                                                    <td className="px-3.5 py-2.5 text-right">
                                                      <div className="inline-flex items-center justify-end gap-1.5">
                                                        {canInspectScope('user', team.teamId) ? (
                                                          <button
                                                            type="button"
                                                            title={`Inspect token & cost analytics for ${user.displayName}`}
                                                            onClick={() => onInspectUsage?.('user', user.userId)}
                                                            className="ledger-btn-secondary h-7 w-7 p-0 text-accent"
                                                          >
                                                            <PieChart className="h-3 w-3" />
                                                          </button>
                                                        ) : null}
                                                        {canEditTeamOrMember(team.teamId) ? (
                                                          <>
                                                            <button
                                                              type="button"
                                                              id={`edit-budget-user-${user.userId}`}
                                                              data-testid={`edit-budget-user-${user.userId}`}
                                                              title="Edit User Budget Policy"
                                                              onClick={() =>
                                                                setPolicyTarget({
                                                                  scopeType: 'user',
                                                                  scopeId: user.userId,
                                                                  scopeName: user.displayName,
                                                                  policy: user.policy,
                                                                  monthlySpendUsd: user.monthlySpendUsd,
                                                                  activeTopupUsd: user.activeTopupUsd,
                                                                })
                                                              }
                                                              className="ledger-btn-secondary h-7 px-2.5 py-0 text-[11.5px]"
                                                            >
                                                              <SlidersHorizontal className="h-3 w-3" />
                                                              Budget
                                                            </button>
                                                            {isAdmin ? (
                                                              <>
                                                                <button
                                                                  type="button"
                                                                  id={`topup-user-${user.userId}`}
                                                                  title="Emergency Ops Top-Up"
                                                                  onClick={() =>
                                                                    setTopUpTarget({
                                                                      mode: 'emergency',
                                                                      scopeType: 'user',
                                                                      scopeId: user.userId,
                                                                      scopeName: user.displayName,
                                                                    })
                                                                  }
                                                                  className="ledger-btn-secondary h-7 w-7 p-0 text-accent"
                                                                >
                                                                  <Zap className="h-3 w-3" />
                                                                </button>
                                                                <button
                                                                  type="button"
                                                                  id={`edit-user-${user.userId}`}
                                                                  title="Edit / Reassign Team"
                                                                  onClick={() =>
                                                                    setEntityDrawer({
                                                                      kind: 'edit-user',
                                                                      user,
                                                                    })
                                                                  }
                                                                  className="ledger-btn-secondary h-7 w-7 p-0"
                                                                >
                                                                  <Edit3 className="h-3 w-3" />
                                                                </button>
                                                                <button
                                                                  type="button"
                                                                  id={`offboard-user-${user.userId}`}
                                                                  disabled={busyUserId === user.userId}
                                                                  title={
                                                                    user.userStatus === 'active'
                                                                      ? 'Suspend / Offboard & Revoke Keys'
                                                                      : 'Reactivate User'
                                                                  }
                                                                  onClick={() =>
                                                                    void handleSuspendOrOffboard(user)
                                                                  }
                                                                  className={`inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors ${
                                                                    user.userStatus === 'active'
                                                                      ? 'border-status-blocked-border bg-status-blocked-bg/70 text-status-blocked hover:bg-status-blocked-bg'
                                                                      : 'border-status-healthy-border bg-status-healthy-bg text-status-healthy'
                                                                  }`}
                                                                >
                                                                  <UserMinus className="h-3 w-3" />
                                                                </button>
                                                              </>
                                                            ) : null}
                                                          </>
                                                        ) : null}
                                                        {!canInspectScope('user', team.teamId) &&
                                                        !canEditTeamOrMember(team.teamId) ? (
                                                          <span className="text-[11px] text-ink-muted">—</span>
                                                        ) : null}
                                                      </div>
                                                    </td>
                                                  ) : null}
                                                </tr>
                                              ))
                                            : null}
                                        </React.Fragment>
                                      );
                                    })
                                  : null}
                              </React.Fragment>
                            );
                          })
                        : null}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Slide-Over Drawers */}
      <PolicyDrawer
        target={policyTarget}
        models={models}
        operatorEmail={operatorEmail}
        onClose={() => setPolicyTarget(null)}
        onSaved={() => void loadData(true)}
      />

      <CreateEntityDrawer
        state={entityDrawer}
        organizations={tree.organizations}
        onClose={() => setEntityDrawer(null)}
        onSaved={() => void loadData(true)}
      />

      <TopUpDrawer
        target={topUpTarget}
        onClose={() => setTopUpTarget(null)}
        onCompleted={() => void loadData(true)}
      />
    </div>
  );
}

function UtilizationCell({
  spend,
  effectiveLimit,
  activeTopup,
  pct,
  status,
  policy,
}: {
  spend: number;
  effectiveLimit: number;
  activeTopup: number;
  pct: number;
  status: BudgetStatus;
  policy: { alertPct1: number; alertPct2: number; downgradePct: number; hardStopPct: number };
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2 font-mono-tabular text-[11.5px]">
        <span>
          <strong className="font-semibold text-ink-primary">{formatCurrency(spend, 2)}</strong>
          <span className="text-ink-muted"> / {formatCurrency(effectiveLimit, 0)}</span>
          {activeTopup > 0 ? (
            <span className="ml-1.5 rounded bg-status-healthy-bg px-1 py-0.5 text-[10px] font-medium text-status-healthy">
              +{formatCurrency(activeTopup, 0)} top-up
            </span>
          ) : null}
        </span>
        <span className="font-semibold text-ink-secondary">{formatPercent(pct)}</span>
      </div>
      <BudgetBar
        utilizationPct={pct}
        status={status}
        alertPct1={policy.alertPct1}
        alertPct2={policy.alertPct2}
        downgradePct={policy.downgradePct}
        hardStopPct={policy.hardStopPct}
        compact
      />
    </div>
  );
}
