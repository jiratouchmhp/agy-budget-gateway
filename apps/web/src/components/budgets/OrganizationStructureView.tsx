import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BusinessUnitNode,
  HierarchyTreeResponse,
  OrgNode,
  TeamNode,
  UserRole,
} from '@agy/shared';
import {
  Archive,
  ArrowRight,
  Building2,
  ChevronRight,
  Layers,
  Pencil,
  Plus,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import { getPaginatedUsers } from '../../api/client';
import { Link } from '../../router';
import { cn } from '../../utils/cn';
import { formatShortDate, pluralize } from '../../utils/format';
import type { AssignMembersTarget } from '../AssignMembersDrawer';
import type { EntityDrawerState } from '../CreateEntityDrawer';
import type { ScopeDeleteTarget } from '../ScopeDeleteModal';
import { CapMeter } from '../ui/Bars';
import { Chip, IconTile } from '../ui/Chip';
import { colorFor, useColorVersion } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { Face } from '../ui/Face';
import { SearchBox } from '../ui/SearchBox';
import { formatMoney } from '../viz';
import { formatCapMoney, usedPercent } from './budgetsUtils';

interface TeamMemberPreview {
  userId: string;
  displayName: string;
  email: string;
  isSecondary: boolean;
  userStatus: string;
}

interface TeamMembersState {
  members: TeamMemberPreview[];
  secondaryCount: number;
  activeCount: number;
  loaded: boolean;
  loading?: boolean;
}

export interface OrganizationStructureViewProps {
  tree: HierarchyTreeResponse;
  role: UserRole | null;
  currentBuId: string | null;
  currentTeamId: string | null;
  canManageOrgAndBus: boolean;
  canManageTeams: boolean;
  canManageUsers: boolean;
  showArchived: boolean;
  archivedCount: number;
  version: number;
  onToggleShowArchived: () => void;
  onOpenEntityDrawer: (state: EntityDrawerState) => void;
  onOpenDeleteModal: (target: ScopeDeleteTarget) => void;
  onOpenAssignMembers: (target: AssignMembersTarget) => void;
}

const MAX_AUTO_DIRECTORY_FETCH = 100;
const MAX_VISIBLE_CHIPS = 5;

export function formatBuDefaultAllowance(bu: BusinessUnitNode): string {
  const daily = bu.policy.defaultMemberDailyUsdLimit;
  const monthly = bu.policy.defaultMemberMonthlyUsdLimit;
  const uncapped = bu.policy.defaultMemberMonthlyUncapped;

  const parts: string[] = [];
  if (typeof daily === 'number' && Number.isFinite(daily)) {
    parts.push(`${formatCapMoney(daily)}/day`);
  }
  if (uncapped) {
    parts.push('uncapped monthly');
  } else if (typeof monthly === 'number' && Number.isFinite(monthly)) {
    parts.push(`${formatCapMoney(monthly)}/mo`);
  }
  return parts.length > 0 ? parts.join(' · ') : 'Inherits organization default';
}

const matchesQuery = (text: string | null | undefined, q: string) =>
  (text ?? '').toLowerCase().includes(q);

export function OrganizationStructureView({
  tree,
  role,
  currentBuId,
  currentTeamId,
  canManageOrgAndBus,
  canManageTeams,
  canManageUsers,
  showArchived,
  archivedCount,
  version,
  onToggleShowArchived,
  onOpenEntityDrawer,
  onOpenDeleteModal,
  onOpenAssignMembers,
}: OrganizationStructureViewProps) {
  useColorVersion();
  const isOrgAdmin = role === 'org_admin';
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';

  const [query, setQuery] = useState('');
  const [openBus, setOpenBus] = useState<Set<string>>(() => new Set());
  const [initialized, setInitialized] = useState(false);
  const [membersByTeam, setMembersByTeam] = useState<Record<string, TeamMembersState>>({});

  const canManageTeamInBu = useCallback(
    (unitId: string) =>
      canManageTeams && (isOrgAdmin || (isBuAdmin && (!currentBuId || unitId === currentBuId))),
    [canManageTeams, isOrgAdmin, isBuAdmin, currentBuId],
  );

  // Scope organizations/BUs/teams to the signed-in role's visibility
  const scopedOrganizations = useMemo<OrgNode[]>(() => {
    return tree.organizations
      .map((org) => {
        let bus = org.businessUnits;
        if (isBuAdmin && currentBuId) {
          bus = bus.filter((b) => b.buId === currentBuId);
        } else if (isTeamManager && currentTeamId) {
          bus = bus
            .map((b) => ({
              ...b,
              teams: b.teams.filter((t) => t.teamId === currentTeamId),
            }))
            .filter((b) => b.teams.length > 0);
        }
        return { ...org, businessUnits: bus };
      })
      .filter((org) => org.businessUnits.length > 0 || isOrgAdmin || role === 'finops_viewer');
  }, [tree.organizations, isBuAdmin, isTeamManager, isOrgAdmin, role, currentBuId, currentTeamId]);

  const allBuIds = useMemo(
    () =>
      scopedOrganizations.flatMap((o) =>
        o.businessUnits.filter((b) => showArchived || b.active).map((b) => b.buId),
      ),
    [scopedOrganizations, showArchived],
  );

  useEffect(() => {
    if (initialized || allBuIds.length === 0) return;
    setInitialized(true);
    setOpenBus(new Set(allBuIds));
  }, [allBuIds, initialized]);

  // For orgs up to 100 users, one bounded call populates primary + secondary preview chips for every team.
  // For large 1,000+ user orgs, admins can preview any team on demand with a bounded 6-person fetch.
  const canAutoLoadPreviews = tree.totals.totalUsers > 0 && tree.totals.totalUsers <= MAX_AUTO_DIRECTORY_FETCH;

  useEffect(() => {
    if (!canAutoLoadPreviews) {
      setMembersByTeam({});
      return;
    }
    let cancelled = false;
    getPaginatedUsers({ page: 1, pageSize: MAX_AUTO_DIRECTORY_FETCH })
      .then((res) => {
        if (cancelled) return;
        const grouped: Record<string, TeamMembersState> = {};
        const ensure = (tid: string): TeamMembersState => {
          if (!grouped[tid]) {
            grouped[tid] = { members: [], secondaryCount: 0, activeCount: 0, loaded: true };
          }
          return grouped[tid];
        };

        for (const u of res.items) {
          const primaryEntry = ensure(u.teamId);
          if (u.userStatus === 'active') primaryEntry.activeCount += 1;
          primaryEntry.members.push({
            userId: u.userId,
            displayName: u.displayName,
            email: u.email,
            isSecondary: false,
            userStatus: u.userStatus,
          });

          const secIds = new Set<string>(u.secondaryTeamIds ?? []);
          if (u.memberships) {
            for (const m of u.memberships) {
              if (m.membershipType === 'secondary' && m.teamId !== u.teamId) {
                secIds.add(m.teamId);
              }
            }
          }
          for (const secTeamId of secIds) {
            const secEntry = ensure(secTeamId);
            secEntry.secondaryCount += 1;
            secEntry.members.push({
              userId: u.userId,
              displayName: u.displayName,
              email: u.email,
              isSecondary: true,
              userStatus: u.userStatus,
            });
          }
        }
        setMembersByTeam(grouped);
      })
      .catch(() => {
        // Non-fatal: structure view still displays exact primary counts from tree
      });

    return () => {
      cancelled = true;
    };
  }, [canAutoLoadPreviews, version]);

  const loadTeamPreview = useCallback(async (teamId: string) => {
    setMembersByTeam((prev) => ({
      ...prev,
      [teamId]: {
        members: prev[teamId]?.members ?? [],
        secondaryCount: prev[teamId]?.secondaryCount ?? 0,
        activeCount: prev[teamId]?.activeCount ?? 0,
        loaded: false,
        loading: true,
      },
    }));
    try {
      const res = await getPaginatedUsers({ teamId, page: 1, pageSize: 8 });
      const previews: TeamMemberPreview[] = res.items.map((u) => ({
        userId: u.userId,
        displayName: u.displayName,
        email: u.email,
        isSecondary: u.teamId !== teamId,
        userStatus: u.userStatus,
      }));
      const secondaryCount = previews.filter((m) => m.isSecondary).length;
      setMembersByTeam((prev) => ({
        ...prev,
        [teamId]: {
          members: previews,
          secondaryCount,
          activeCount: res.facets.active,
          loaded: true,
          loading: false,
        },
      }));
    } catch {
      setMembersByTeam((prev) => ({
        ...prev,
        [teamId]: {
          members: [],
          secondaryCount: 0,
          activeCount: 0,
          loaded: true,
          loading: false,
        },
      }));
    }
  }, []);

  const toggleBu = (buId: string) => {
    setOpenBus((prev) => {
      const next = new Set(prev);
      if (!next.delete(buId)) next.add(buId);
      return next;
    });
  };

  const allExpanded = allBuIds.length > 0 && allBuIds.every((id) => openBus.has(id));
  const toggleAllBus = () => {
    setOpenBus(allExpanded ? new Set() : new Set(allBuIds));
  };

  const qLower = query.trim().toLowerCase();
  const activeOrgsCount = tree.organizations.filter((o) => o.active).length;

  const filteredOrgs = useMemo(() => {
    return scopedOrganizations.map((org) => {
      const visibleBus = org.businessUnits.filter((b) => showArchived || b.active);
      const matchedBus = visibleBus
        .map((bu) => {
          const visibleTeams = bu.teams.filter((t) => showArchived || t.active);
          if (!qLower) return { bu, teams: visibleTeams };

          const orgMatches = matchesQuery(org.name, qLower) || matchesQuery(org.costCenter, qLower);
          const buMatches =
            orgMatches ||
            matchesQuery(bu.name, qLower) ||
            matchesQuery(bu.costCenter, qLower) ||
            matchesQuery(bu.buAdminEmail, qLower);
          const matchingTeams = visibleTeams.filter(
            (tm) =>
              buMatches ||
              matchesQuery(tm.name, qLower) ||
              matchesQuery(tm.managerEmail, qLower),
          );
          if (buMatches || matchingTeams.length > 0) {
            return { bu, teams: matchingTeams };
          }
          return null;
        })
        .filter((entry): entry is { bu: BusinessUnitNode; teams: TeamNode[] } => entry !== null);

      return { org, bus: matchedBus };
    });
  }, [scopedOrganizations, showArchived, qLower]);

  const totalMatchingBus = filteredOrgs.reduce((acc, item) => acc + item.bus.length, 0);

  const totalArchivedCount = useMemo(
    () =>
      Math.max(
        archivedCount,
        scopedOrganizations.reduce(
          (sum, o) =>
            sum +
            o.businessUnits.reduce(
              (buSum, b) => buSum + (b.active ? 0 : 1) + b.teams.filter((t) => !t.active).length,
              0,
            ),
          0,
        ),
      ),
    [archivedCount, scopedOrganizations],
  );

  return (
    <div className="space-y-4" data-testid="organization-structure-view">
      {/* Top toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-line bg-card px-4 py-3 shadow-[var(--elevation-card)]">
        <SearchBox
          value={query}
          onChange={setQuery}
          label="Search business units, teams, cost centers, or owners"
          placeholder="Search units, teams, or cost centers"
          testId="org-structure-search"
          className="w-full sm:w-80"
        />

        <div className="flex flex-wrap items-center gap-2">
          {totalArchivedCount > 0 ? (
            <button
              type="button"
              data-testid="structure-toggle-archived"
              onClick={onToggleShowArchived}
              className={cn(
                'ledger-btn-secondary ledger-btn-sm',
                showArchived && 'border-plot/40 bg-accent-subtle/50 text-plot',
              )}
            >
              <Archive className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              {showArchived ? 'Hide archived' : `Show archived (${totalArchivedCount})`}
            </button>
          ) : null}

          {allBuIds.length > 0 ? (
            <button
              type="button"
              data-testid="structure-expand-toggle"
              onClick={toggleAllBus}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              {allExpanded ? 'Collapse all' : 'Expand all'}
            </button>
          ) : null}

          {canManageOrgAndBus ? (
            <button
              type="button"
              data-testid="btn-add-organization"
              onClick={() => onOpenEntityDrawer({ kind: 'org' })}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
              Add organization
            </button>
          ) : null}
        </div>
      </div>

      {filteredOrgs.map(({ org, bus }) => {
        const activeBusInOrg = org.businessUnits.filter((b) => b.active);
        const allActiveTeamsInOrg = activeBusInOrg.flatMap((b) =>
          b.teams.filter((t) => t.active).map((t) => ({ ...t, buName: b.name })),
        );
        const archivedBusInOrg = org.businessUnits.length - activeBusInOrg.length;
        const totalTeamsInOrg = org.businessUnits.reduce((n, b) => n + b.teams.length, 0);
        const archivedTeamsInOrg = totalTeamsInOrg - allActiveTeamsInOrg.length;

        const isOnlyActiveOrg =
          tree.organizations.length <= 1 || (org.active && activeOrgsCount <= 1);
        const orgHasBus = org.buCount > 0;
        const orgDeleteDisabled = isOnlyActiveOrg || orgHasBus;
        const orgDeleteTooltip = isOnlyActiveOrg
          ? 'At least one active organization is required'
          : orgHasBus
            ? `Delete or empty all ${pluralize(org.buCount, 'business unit')} before deleting this organization`
            : 'Delete this empty organization';

        const defaultBuForAdd =
          (isBuAdmin && currentBuId) || activeBusInOrg[0]?.buId || org.businessUnits[0]?.buId;
        const defaultTeamForAdd =
          allActiveTeamsInOrg.find((t) => t.buId === defaultBuForAdd)?.teamId ??
          allActiveTeamsInOrg[0]?.teamId;

        const totalBuPool = activeBusInOrg.reduce(
          (sum, b) => sum + (b.policy.monthlyUncapped ? 0 : Math.max(0, b.effectiveLimitUsd)),
          0,
        );

        return (
          <div key={org.orgId} className="space-y-3" data-testid={`org-structure-group-${org.orgId}`}>
            {/* Organization Card */}
            <section
              data-testid={`org-card-${org.orgId}`}
              className="overflow-hidden rounded-2xl border border-line bg-card shadow-[var(--elevation-card)]"
            >
              <div className="flex flex-wrap items-start justify-between gap-3 px-5 py-4">
                <div className="flex min-w-0 flex-1 items-start gap-3.5">
                  <IconTile icon={Building2} tone="blue" size="md" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="truncate text-lead font-semibold text-secondary-ink">
                        {org.name}
                      </h2>
                      {org.costCenter ? (
                        <span className="rounded-md border border-line bg-paper px-2 py-0.5 font-mono-tabular text-caption font-medium text-mid">
                          {org.costCenter}
                        </span>
                      ) : null}
                      {!org.active ? <Chip tone="plain">Archived</Chip> : null}
                    </div>
                    <p className="mt-0.5 text-small text-muted">
                      Top-level organization · Billing hierarchy anchor for business units, teams,
                      and people
                    </p>
                  </div>
                </div>

                {canManageOrgAndBus ? (
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid={`org-edit-btn-${org.orgId}`}
                      onClick={() => onOpenEntityDrawer({ kind: 'edit-org', org })}
                      className="ledger-btn-secondary ledger-btn-sm"
                    >
                      <Pencil className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                      Edit organization
                    </button>
                    <button
                      type="button"
                      data-testid={`org-delete-btn-${org.orgId}`}
                      disabled={orgDeleteDisabled}
                      title={orgDeleteTooltip}
                      onClick={() =>
                        onOpenDeleteModal({
                          kind: 'org',
                          org,
                          totalOrgs: tree.organizations.length,
                          activeOrgsCount,
                        })
                      }
                      className={cn(
                        'ledger-btn-secondary ledger-btn-sm',
                        !orgDeleteDisabled &&
                          'text-status-blocked hover:border-status-blocked-border hover:bg-status-blocked-bg/50',
                      )}
                    >
                      <Trash2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                      Delete
                    </button>
                  </div>
                ) : null}
              </div>

              {/* 4-column metric strip */}
              <div className="grid grid-cols-2 gap-3 border-t border-line bg-paper/50 px-5 py-3.5 lg:grid-cols-4">
                <div className="rounded-xl border border-line bg-card px-3.5 py-2.5">
                  <p className="text-caption text-muted">Monthly cap</p>
                  <p className="mt-0.5 font-mono-tabular text-lead font-semibold text-ink">
                    {org.policy.monthlyUncapped ? 'Uncapped' : formatCapMoney(org.effectiveLimitUsd)}
                  </p>
                  <p className="mt-0.5 text-caption text-mid">
                    {formatMoney(org.monthlySpendUsd)} used this month
                  </p>
                </div>

                <div className="rounded-xl border border-line bg-card px-3.5 py-2.5">
                  <p className="text-caption text-muted">Business units</p>
                  <p className="mt-0.5 font-mono-tabular text-lead font-semibold text-ink">
                    {activeBusInOrg.length.toLocaleString('en-US')}
                  </p>
                  <p className="mt-0.5 text-caption text-mid">
                    {archivedBusInOrg > 0
                      ? `${archivedBusInOrg} archived`
                      : 'Active cost centers'}
                  </p>
                </div>

                <div className="rounded-xl border border-line bg-card px-3.5 py-2.5">
                  <p className="text-caption text-muted">Teams</p>
                  <p className="mt-0.5 font-mono-tabular text-lead font-semibold text-ink">
                    {allActiveTeamsInOrg.length.toLocaleString('en-US')}
                  </p>
                  <p className="mt-0.5 text-caption text-mid">
                    {archivedTeamsInOrg > 0 ? `${archivedTeamsInOrg} archived` : 'Active teams'}
                  </p>
                </div>

                <div className="rounded-xl border border-line bg-card px-3.5 py-2.5">
                  <p className="text-caption text-muted">People</p>
                  <p className="mt-0.5 font-mono-tabular text-lead font-semibold text-ink">
                    {org.userCount.toLocaleString('en-US')}
                  </p>
                  <p className="mt-0.5 text-caption text-mid">
                    {tree.organizations.length === 1
                      ? `${tree.totals.activeUsers.toLocaleString('en-US')} active`
                      : 'Primary org members'}
                  </p>
                </div>
              </div>

              {/* Proportional cobalt budget distribution across Business Units */}
              {activeBusInOrg.length > 0 && totalBuPool > 0 ? (
                <div className="border-t border-line px-5 py-3">
                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-caption text-muted">
                    <span>Business unit pool distribution</span>
                    <span className="font-mono-tabular">
                      {formatCapMoney(totalBuPool)} allocated across{' '}
                      {pluralize(activeBusInOrg.length, 'business unit')}
                    </span>
                  </div>
                  <div className="flex h-2 w-full overflow-hidden rounded-full bg-well">
                    {activeBusInOrg.map((b) => {
                      const share = b.policy.monthlyUncapped
                        ? 0
                        : (Math.max(0, b.effectiveLimitUsd) / totalBuPool) * 100;
                      if (share <= 0) return null;
                      return (
                        <div
                          key={b.buId}
                          title={`${b.name}: ${formatCapMoney(b.effectiveLimitUsd)} (${share.toFixed(0)}%)`}
                          style={{
                            width: `${share}%`,
                            backgroundColor: colorFor('unit', b.buId),
                          }}
                          className="h-full border-r border-card last:border-r-0 transition-[width] duration-300"
                        />
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {/* Quick actions bar */}
              <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-line px-5 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  {canManageOrgAndBus ? (
                    <button
                      type="button"
                      data-testid="structure-add-bu-btn"
                      onClick={() => onOpenEntityDrawer({ kind: 'bu', defaultOrgId: org.orgId })}
                      className="ledger-btn-primary ledger-btn-sm"
                    >
                      <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
                      Add business unit
                    </button>
                  ) : null}
                  {canManageTeams && activeBusInOrg.length > 0 ? (
                    <button
                      type="button"
                      data-testid="structure-add-team-btn"
                      onClick={() =>
                        onOpenEntityDrawer({
                          kind: 'team',
                          defaultOrgId: org.orgId,
                          defaultBuId: defaultBuForAdd,
                        })
                      }
                      className="ledger-btn-secondary ledger-btn-sm"
                    >
                      <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
                      Add team
                    </button>
                  ) : null}
                  {canManageUsers && allActiveTeamsInOrg.length > 0 ? (
                    <button
                      type="button"
                      data-testid="structure-add-person-btn"
                      onClick={() =>
                        onOpenEntityDrawer({
                          kind: 'user',
                          defaultOrgId: org.orgId,
                          defaultBuId: defaultBuForAdd,
                          defaultTeamId: defaultTeamForAdd,
                        })
                      }
                      className="ledger-btn-secondary ledger-btn-sm"
                    >
                      <UserPlus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                      Add person
                    </button>
                  ) : null}
                </div>

                <Link
                  to={{ page: 'people' }}
                  data-testid={`org-view-people-${org.orgId}`}
                  className="inline-flex items-center gap-1 text-small font-medium text-plot hover:underline"
                >
                  View in People
                  <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                </Link>
              </div>
            </section>

            {/* Expandable Business Units tree */}
            <div className="space-y-3 sm:ml-4 sm:border-l-2 sm:border-line sm:pl-4">
              {bus.length === 0 ? (
                <div className="rounded-2xl border border-line bg-card p-6">
                  <EmptyArt
                    size="sm"
                    scene={qLower ? 'search' : 'list'}
                    title={
                      qLower
                        ? 'No matching business units or teams'
                        : 'No business units in this organization yet'
                    }
                    detail={
                      qLower
                        ? 'Try another name, cost center, or owner email.'
                        : 'Add a business unit to organize teams and set shared monthly caps.'
                    }
                    action={
                      qLower ? (
                        <button
                          type="button"
                          onClick={() => setQuery('')}
                          className="ledger-btn-secondary ledger-btn-sm"
                        >
                          Clear search
                        </button>
                      ) : canManageOrgAndBus ? (
                        <button
                          type="button"
                          onClick={() =>
                            onOpenEntityDrawer({ kind: 'bu', defaultOrgId: org.orgId })
                          }
                          className="ledger-btn-primary ledger-btn-sm"
                        >
                          <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
                          Add business unit
                        </button>
                      ) : undefined
                    }
                  />
                </div>
              ) : (
                bus.map(({ bu, teams }) => {
                  const isOpen = qLower ? true : openBus.has(bu.buId);
                  const activeBuTeams = bu.teams.filter((t) => t.active);
                  const buDeleteDisabled = bu.active && activeBusInOrg.length <= 1;
                  const buDeleteTooltip = buDeleteDisabled
                    ? 'Cannot delete the only active business unit in this organization'
                    : `Delete ${bu.name}`;
                  const scopedActiveTeamsForDelete = isBuAdmin
                    ? activeBuTeams.map((t) => ({ ...t, buName: bu.name }))
                    : allActiveTeamsInOrg;

                  return (
                    <section
                      key={bu.buId}
                      data-testid={`bu-card-${bu.buId}`}
                      className="overflow-hidden rounded-2xl border border-line bg-card shadow-[var(--elevation-card)]"
                    >
                      {/* BU Header */}
                      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                        <div className="flex min-w-0 flex-1 items-start gap-2.5">
                          <button
                            type="button"
                            onClick={() => toggleBu(bu.buId)}
                            aria-expanded={isOpen}
                            aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${bu.name}`}
                            data-testid={`bu-toggle-${bu.buId}`}
                            className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg text-muted transition-colors hover:bg-well hover:text-ink"
                          >
                            <ChevronRight
                              className={cn(
                                'size-4 transition-transform duration-150',
                                isOpen && 'rotate-90',
                              )}
                              strokeWidth={2}
                              aria-hidden="true"
                            />
                          </button>

                          <IconTile icon={Layers} tone={bu.active ? 'blue' : 'plain'} size="sm" />

                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className="size-2 shrink-0 rounded-full"
                                style={{ backgroundColor: colorFor('unit', bu.buId) }}
                                aria-hidden="true"
                              />
                              <h3 className="truncate text-body font-semibold text-secondary-ink">
                                {bu.name}
                              </h3>
                              {bu.costCenter ? (
                                <span className="rounded-md border border-line bg-paper px-2 py-0.5 font-mono-tabular text-caption text-mid">
                                  {bu.costCenter}
                                </span>
                              ) : null}
                              {!bu.active ? <Chip tone="plain">Archived</Chip> : null}
                            </div>

                            <div className="mt-1 space-y-0.5 text-caption text-muted">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                <span className="truncate">
                                  {bu.buAdminEmail ? `Admin: ${bu.buAdminEmail}` : 'No unit admin'}
                                </span>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono-tabular">
                                  {pluralize(activeBuTeams.length, 'team')}
                                </span>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono-tabular">
                                  {pluralize(bu.userCount, 'person', 'people')}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                <span>
                                  Pool:{' '}
                                  <strong className="font-mono-tabular font-medium text-ink">
                                    {bu.policy.monthlyUncapped
                                      ? 'Uncapped'
                                      : formatCapMoney(bu.effectiveLimitUsd)}
                                  </strong>{' '}
                                  ({formatMoney(bu.monthlySpendUsd)} used)
                                </span>
                                <span aria-hidden="true">·</span>
                                <span>
                                  Default allowance:{' '}
                                  <strong className="font-medium text-mid">
                                    {formatBuDefaultAllowance(bu)}
                                  </strong>
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>

                        {/* Direct visible BU actions (never buried only in overflow menu) */}
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          <Link
                            to={{ page: 'people', params: { scopeType: 'bu', scopeId: bu.buId } }}
                            data-testid={`bu-view-people-${bu.buId}`}
                            className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-caption font-medium text-plot transition-colors hover:bg-accent-subtle/50"
                          >
                            View in People
                            <ArrowRight className="size-3" strokeWidth={2} aria-hidden="true" />
                          </Link>

                          {canManageTeamInBu(bu.buId) ? (
                            <button
                              type="button"
                              data-testid={`bu-add-team-btn-${bu.buId}`}
                              disabled={!bu.active}
                              title={
                                !bu.active
                                  ? 'Restore business unit before adding teams'
                                  : `Add team inside ${bu.name}`
                              }
                              onClick={() =>
                                onOpenEntityDrawer({
                                  kind: 'team',
                                  defaultOrgId: org.orgId,
                                  defaultBuId: bu.buId,
                                })
                              }
                              className="ledger-btn-secondary ledger-btn-sm"
                            >
                              <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
                              Team
                            </button>
                          ) : null}

                          {canManageOrgAndBus ? (
                            <>
                              <button
                                type="button"
                                data-testid={`bu-edit-btn-${bu.buId}`}
                                onClick={() => onOpenEntityDrawer({ kind: 'edit-bu', bu })}
                                className="ledger-btn-secondary ledger-btn-sm"
                              >
                                <Pencil className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                                Edit
                              </button>
                              <button
                                type="button"
                                data-testid={`bu-delete-btn-${bu.buId}`}
                                disabled={buDeleteDisabled}
                                title={buDeleteTooltip}
                                onClick={() =>
                                  onOpenDeleteModal({
                                    kind: 'bu',
                                    bu,
                                    alternateBus: activeBusInOrg.filter(
                                      (alt) => alt.buId !== bu.buId,
                                    ),
                                  })
                                }
                                className={cn(
                                  'ledger-btn-secondary ledger-btn-sm',
                                  !buDeleteDisabled &&
                                    'text-status-blocked hover:border-status-blocked-border hover:bg-status-blocked-bg/50',
                                )}
                              >
                                <Trash2
                                  className="size-3.5"
                                  strokeWidth={1.75}
                                  aria-hidden="true"
                                />
                                Delete
                              </button>
                            </>
                          ) : null}
                        </div>
                      </div>

                      {/* Nested Team rows */}
                      {isOpen ? (
                        <div className="divide-y divide-line border-t border-line bg-paper/30">
                          {teams.length === 0 ? (
                            <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-4 pl-10 text-small text-muted">
                              <span>No teams inside {bu.name} yet.</span>
                              {canManageTeamInBu(bu.buId) && bu.active ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onOpenEntityDrawer({
                                      kind: 'team',
                                      defaultOrgId: org.orgId,
                                      defaultBuId: bu.buId,
                                    })
                                  }
                                  className="ledger-btn-secondary ledger-btn-sm"
                                >
                                  <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
                                  Add team
                                </button>
                              ) : null}
                            </div>
                          ) : (
                            teams.map((tm) => {
                              const teamPreview = membersByTeam[tm.teamId];
                              const secondaryCount = teamPreview?.secondaryCount ?? 0;
                              const previewMembers = teamPreview?.members ?? [];
                              const teamDeleteDisabled =
                                tm.active && scopedActiveTeamsForDelete.length <= 1;
                              const teamDeleteTooltip = teamDeleteDisabled
                                ? 'Cannot delete the only active team in this scope'
                                : `Delete ${tm.name}`;
                              const teamUsedPct = tm.policy.monthlyUncapped
                                ? null
                                : usedPercent(tm);

                              return (
                                <div
                                  key={tm.teamId}
                                  data-testid={`team-row-${tm.teamId}`}
                                  className="px-4 py-3.5 pl-6 transition-colors hover:bg-card/80 sm:pl-11"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-3">
                                    <div className="min-w-0 flex-1">
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span
                                          className={cn(
                                            'size-2 shrink-0 rounded-full',
                                            tm.active ? 'bg-plot' : 'bg-muted',
                                          )}
                                          aria-hidden="true"
                                        />
                                        <span className="truncate text-body font-medium text-ink">
                                          {tm.name}
                                        </span>
                                        {!tm.active ? <Chip tone="plain">Archived</Chip> : null}
                                        {tm.expiresAt ? (
                                          <Chip tone="warn">
                                            Expires {formatShortDate(tm.expiresAt)}
                                          </Chip>
                                        ) : null}
                                      </div>

                                      <div className="mt-1 space-y-0.5 text-caption text-muted">
                                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                          <span className="truncate">
                                            Manager: {tm.managerEmail || 'Unassigned'}
                                          </span>
                                          <span aria-hidden="true">·</span>
                                          <span className="inline-flex items-center gap-1.5 font-mono-tabular">
                                            <strong className="font-medium text-ink">
                                              {pluralize(tm.userCount, 'primary member')}
                                            </strong>
                                            {secondaryCount > 0 ? (
                                              <span
                                                data-testid={`team-secondary-count-${tm.teamId}`}
                                                className="rounded-full bg-accent-subtle px-2 py-0.5 font-medium text-plot"
                                              >
                                                +{secondaryCount} secondary
                                              </span>
                                            ) : null}
                                          </span>
                                        </div>
                                        <div className="flex flex-wrap items-center gap-2">
                                          <span>
                                            Pool:{' '}
                                            <strong className="font-mono-tabular font-medium text-ink">
                                              {tm.policy.monthlyUncapped
                                                ? 'Uncapped'
                                                : formatCapMoney(tm.effectiveLimitUsd)}
                                            </strong>{' '}
                                            ({formatMoney(tm.monthlySpendUsd)} used)
                                          </span>
                                          {teamUsedPct !== null ? (
                                            <span className="hidden w-16 sm:inline-block">
                                              <CapMeter
                                                usedPct={teamUsedPct}
                                                thresholds={{
                                                  warn: tm.policy.alertPct1,
                                                  cheaper: tm.policy.downgradePct,
                                                }}
                                                label={tm.name}
                                              />
                                            </span>
                                          ) : null}
                                        </div>
                                      </div>
                                    </div>

                                    {/* Direct Team action buttons */}
                                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                      {canManageTeamInBu(tm.buId) ? (
                                        <>
                                          <button
                                            type="button"
                                            data-testid={`team-members-btn-${tm.teamId}`}
                                            disabled={!tm.active}
                                            title={
                                              !tm.active
                                                ? 'Restore team before managing members'
                                                : 'Move primary members or add secondary members'
                                            }
                                            onClick={() =>
                                              onOpenAssignMembers({ team: tm, buName: bu.name })
                                            }
                                            className="ledger-btn-secondary ledger-btn-sm"
                                          >
                                            <Users
                                              className="size-3.5"
                                              strokeWidth={1.75}
                                              aria-hidden="true"
                                            />
                                            Members
                                          </button>
                                          <button
                                            type="button"
                                            data-testid={`team-edit-btn-${tm.teamId}`}
                                            onClick={() =>
                                              onOpenEntityDrawer({ kind: 'edit-team', team: tm })
                                            }
                                            className="ledger-btn-secondary ledger-btn-sm"
                                          >
                                            <Pencil
                                              className="size-3.5"
                                              strokeWidth={1.75}
                                              aria-hidden="true"
                                            />
                                            Edit
                                          </button>
                                          <button
                                            type="button"
                                            data-testid={`team-delete-btn-${tm.teamId}`}
                                            disabled={teamDeleteDisabled}
                                            title={teamDeleteTooltip}
                                            onClick={() =>
                                              onOpenDeleteModal({
                                                kind: 'team',
                                                team: tm,
                                                alternateTeams: scopedActiveTeamsForDelete
                                                  .filter((alt) => alt.teamId !== tm.teamId)
                                                  .map((alt) => ({
                                                    teamId: alt.teamId,
                                                    name: alt.name,
                                                    buName: alt.buName,
                                                  })),
                                              })
                                            }
                                            className={cn(
                                              'ledger-btn-secondary ledger-btn-sm',
                                              !teamDeleteDisabled &&
                                                'text-status-blocked hover:border-status-blocked-border hover:bg-status-blocked-bg/50',
                                            )}
                                          >
                                            <Trash2
                                              className="size-3.5"
                                              strokeWidth={1.75}
                                              aria-hidden="true"
                                            />
                                            Delete
                                          </button>
                                        </>
                                      ) : null}
                                    </div>
                                  </div>

                                  {/* Compact member preview chips & View in People link */}
                                  <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 pl-4">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      {previewMembers.length > 0 ? (
                                        <>
                                          {previewMembers.slice(0, MAX_VISIBLE_CHIPS).map((m) => (
                                            <span
                                              key={`${m.userId}:${m.isSecondary ? 'sec' : 'pri'}`}
                                              title={`${m.displayName} (${m.email})${m.isSecondary ? ' · Secondary member' : ''}`}
                                              className={cn(
                                                'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-caption',
                                                m.isSecondary
                                                  ? 'border-plot/30 bg-accent-subtle/40 text-ink'
                                                  : 'border-line bg-card text-ink',
                                              )}
                                            >
                                              <Face name={m.displayName} size={18} />
                                              <span className="max-w-[130px] truncate font-medium">
                                                {m.displayName}
                                              </span>
                                              {m.isSecondary ? (
                                                <span className="text-caption text-plot">
                                                  Secondary
                                                </span>
                                              ) : null}
                                            </span>
                                          ))}
                                          {previewMembers.length > MAX_VISIBLE_CHIPS ? (
                                            <span className="inline-flex items-center rounded-full border border-line bg-well px-2 py-0.5 font-mono-tabular text-caption text-mid">
                                              +{previewMembers.length - MAX_VISIBLE_CHIPS} more
                                            </span>
                                          ) : null}
                                        </>
                                      ) : tm.userCount === 0 && secondaryCount === 0 ? (
                                        <span className="text-caption text-muted">
                                          No members assigned yet
                                        </span>
                                      ) : !canAutoLoadPreviews && !teamPreview?.loaded ? (
                                        <button
                                          type="button"
                                          disabled={teamPreview?.loading}
                                          onClick={() => void loadTeamPreview(tm.teamId)}
                                          className="text-caption font-medium text-plot hover:underline disabled:opacity-50"
                                        >
                                          {teamPreview?.loading
                                            ? 'Loading members…'
                                            : `Preview ${pluralize(tm.userCount, 'member')}`}
                                        </button>
                                      ) : (
                                        <span className="text-caption text-muted">
                                          {pluralize(tm.userCount, 'member')}
                                        </span>
                                      )}
                                    </div>

                                    <Link
                                      to={{
                                        page: 'people',
                                        params: { scopeType: 'team', scopeId: tm.teamId },
                                      }}
                                      data-testid={`team-view-people-${tm.teamId}`}
                                      className="inline-flex items-center gap-1 text-caption font-medium text-plot hover:underline"
                                    >
                                      View in People
                                      <ArrowRight
                                        className="size-3"
                                        strokeWidth={2}
                                        aria-hidden="true"
                                      />
                                    </Link>
                                  </div>
                                </div>
                              );
                            })
                          )}
                        </div>
                      ) : null}
                    </section>
                  );
                })
              )}
            </div>
          </div>
        );
      })}

      {filteredOrgs.length === 0 || (qLower && totalMatchingBus === 0 && filteredOrgs.length === 0) ? (
        <div className="rounded-2xl border border-line bg-card p-6">
          <EmptyArt
            size="sm"
            scene="search"
            title="No organizations match your search"
            detail="Clear the search filter to view the full organization structure."
            action={
              <button
                type="button"
                onClick={() => setQuery('')}
                className="ledger-btn-secondary ledger-btn-sm"
              >
                Clear search
              </button>
            }
          />
        </div>
      ) : null}
    </div>
  );
}
