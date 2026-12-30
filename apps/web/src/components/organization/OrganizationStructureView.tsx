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
  Users,
} from 'lucide-react';
import { getPaginatedUsers } from '../../api/client';
import { Link } from '../../router';
import { cn } from '../../utils/cn';
import { formatShortDate, pluralize } from '../../utils/format';
import type { AssignMembersTarget } from '../AssignMembersDrawer';
import type { ScopeDeleteTarget } from '../ScopeDeleteModal';
import { Chip, IconTile } from '../ui/Chip';
import { colorFor, useColorVersion } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { Face } from '../ui/Face';
import { SearchBox } from '../ui/SearchBox';
import type { OrganizationEntityDrawerState } from './OrganizationEntityDrawer';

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

export interface OrganizationFocusTarget {
  buId: string;
  teamId?: string;
  nonce: number;
}

export interface OrganizationStructureViewProps {
  tree: HierarchyTreeResponse;
  role: UserRole | null;
  currentBuId: string | null;
  currentTeamId: string | null;
  canManageOrgAndBus: boolean;
  canManageTeams: boolean;
  showArchived: boolean;
  archivedCount: number;
  version: number;
  /** External jump target triggered by clicking a bar in the headcount chart. */
  focusTarget?: OrganizationFocusTarget | null;
  /** Optional callback reporting secondary counts per BU and team when previews load. */
  onSecondaryCountsChange?: (
    byBu: ReadonlyMap<string, number>,
    byTeam: ReadonlyMap<string, number>,
  ) => void;
  onToggleShowArchived: () => void;
  onOpenEntityDrawer: (state: OrganizationEntityDrawerState) => void;
  onOpenDeleteModal: (target: ScopeDeleteTarget) => void;
  onOpenAssignMembers: (target: AssignMembersTarget) => void;
}

const MAX_AUTO_DIRECTORY_FETCH = 100;
const MAX_VISIBLE_CHIPS = 5;
const RECENT_TEAM_MOVE_WINDOW_MS = 31 * 86_400_000;

/** Calm copy shared with team move drawers to explain why earlier spend stays with the old unit. */
export const MOVED_TEAM_SPEND_DIALOG_NOTE =
  'Spend from earlier this month stays with the previous unit.';

/** Returns true when a team move falls within the active billing month or the last 31 days. */
export function isRecentTeamMove(
  movedAt: string | null | undefined,
  referenceIso?: string | null,
  billingMonth?: string | null,
): boolean {
  if (!movedAt) return false;
  const movedMs = Date.parse(movedAt);
  if (Number.isNaN(movedMs)) return false;
  const trimmedMonth = billingMonth?.trim();
  if (trimmedMonth && /^\d{4}-\d{2}/.test(trimmedMonth)) {
    const movedMonth = new Date(movedMs).toISOString().slice(0, 7);
    if (movedMonth === trimmedMonth.slice(0, 7)) return true;
  }
  const parsedRef = referenceIso ? Date.parse(referenceIso) : Number.NaN;
  const refMs = Number.isFinite(parsedRef) ? parsedRef : Date.now();
  const ageMs = refMs - movedMs;
  return ageMs >= -86_400_000 && ageMs <= RECENT_TEAM_MOVE_WINDOW_MS;
}

/** Formats the muted note displayed on a recently moved team row. */
export function formatMovedTeamNote(
  team: Pick<TeamNode, 'buId' | 'movedFromBuId' | 'movedFromBuName' | 'movedAt'>,
  buNameById?: ReadonlyMap<string, string>,
): string | null {
  if (!team.movedAt) return null;
  if (team.movedFromBuId && team.movedFromBuId === team.buId) return null;
  const previousUnit =
    team.movedFromBuName?.trim() ||
    (team.movedFromBuId ? buNameById?.get(team.movedFromBuId) : undefined) ||
    (team.movedFromBuId ? 'another unit' : null);
  if (!previousUnit) return null;
  return `Moved from ${previousUnit} on ${formatShortDate(team.movedAt)}. Earlier spend stays with that unit.`;
}

/** Formats the muted note displayed on a business unit that recently had teams moved out. */
export function formatMovedOutTeamsNote(
  movedOutTeams: ReadonlyArray<Pick<TeamNode, 'name' | 'movedAt'>>,
): string | null {
  if (movedOutTeams.length === 0) return null;
  if (movedOutTeams.length === 1) {
    const only = movedOutTeams[0];
    return `${only.name} moved out on ${formatShortDate(only.movedAt)}. Earlier spend stays with this unit.`;
  }
  return `${movedOutTeams.length.toLocaleString('en-US')} teams moved out recently. Their earlier spend stays with this unit.`;
}

const matchesQuery = (text: string | null | undefined, q: string) =>
  (text ?? '').toLowerCase().includes(q);

/**
 * Pure organization hierarchy view: organizations, business units, teams, cost centers,
 * owners/managers, expiration dates, and primary/secondary member assignment.
 */
export function OrganizationStructureView({
  tree,
  role,
  currentBuId,
  currentTeamId,
  canManageOrgAndBus,
  canManageTeams,
  showArchived,
  archivedCount,
  version,
  focusTarget = null,
  onSecondaryCountsChange,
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
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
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

  // Expand and smoothly scroll to a BU or team card when clicked from the headcount chart.
  useEffect(() => {
    if (!focusTarget) return;
    setOpenBus((prev) => {
      if (prev.has(focusTarget.buId)) return prev;
      const next = new Set(prev);
      next.add(focusTarget.buId);
      return next;
    });
    const elementId = focusTarget.teamId
      ? `org-team-row-${focusTarget.teamId}`
      : `org-bu-card-${focusTarget.buId}`;
    setHighlightedId(focusTarget.teamId ?? focusTarget.buId);

    const frame = window.requestAnimationFrame(() => {
      document.getElementById(elementId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    const timer = window.setTimeout(() => setHighlightedId(null), 1800);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [focusTarget]);

  // For orgs up to 100 users, one bounded call populates primary + secondary preview chips for every team.
  // For large 1,000+ user orgs, admins can preview any team on demand with a bounded 8-person fetch.
  const canAutoLoadPreviews =
    tree.totals.totalUsers > 0 && tree.totals.totalUsers <= MAX_AUTO_DIRECTORY_FETCH;

  useEffect(() => {
    if (!canAutoLoadPreviews) {
      setMembersByTeam({});
      onSecondaryCountsChange?.(new Map(), new Map());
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

        if (onSecondaryCountsChange) {
          const byTeam = new Map<string, number>();
          const byBu = new Map<string, number>();
          for (const [tid, st] of Object.entries(grouped)) {
            if (st.secondaryCount > 0) byTeam.set(tid, st.secondaryCount);
          }
          for (const org of tree.organizations) {
            for (const bu of org.businessUnits) {
              const secSum = bu.teams.reduce((n, tm) => n + (byTeam.get(tm.teamId) ?? 0), 0);
              if (secSum > 0) byBu.set(bu.buId, secSum);
            }
          }
          onSecondaryCountsChange(byBu, byTeam);
        }
      })
      .catch(() => {
        // Non-fatal: structure view still displays exact primary counts from tree
      });

    return () => {
      cancelled = true;
    };
  }, [canAutoLoadPreviews, version, tree.organizations, onSecondaryCountsChange]);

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

  const { buNameById, movedOutTeamsByBuId } = useMemo(() => {
    const names = new Map<string, string>();
    const movedOut = new Map<string, TeamNode[]>();
    for (const org of tree.organizations) {
      for (const bu of org.businessUnits) {
        names.set(bu.buId, bu.name);
      }
    }
    for (const org of tree.organizations) {
      for (const bu of org.businessUnits) {
        for (const tm of bu.teams) {
          if (
            tm.movedFromBuId &&
            tm.movedFromBuId !== tm.buId &&
            isRecentTeamMove(tm.movedAt, tree.generatedAt, tree.billingMonth)
          ) {
            const list = movedOut.get(tm.movedFromBuId) ?? [];
            list.push(tm);
            movedOut.set(tm.movedFromBuId, list);
          }
        }
      }
    }
    return { buNameById: names, movedOutTeamsByBuId: movedOut };
  }, [tree.organizations, tree.generatedAt, tree.billingMonth]);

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
          label="Search business units, teams, cost centers, or managers"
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
        const unitsWithCostCenter = activeBusInOrg.filter((b) => Boolean(b.costCenter?.trim())).length;
        const teamsWithManager = allActiveTeamsInOrg.filter((t) => Boolean(t.managerEmail?.trim())).length;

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

        return (
          <div key={org.orgId} className="space-y-3" data-testid={`org-structure-group-${org.orgId}`}>
            {/* Organization Card */}
            <section
              data-testid={`org-card-${org.orgId}`}
              className="overflow-hidden rounded-2xl border border-line bg-card shadow-[var(--elevation-card)]"
            >
              <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-start sm:justify-between sm:flex-wrap sm:px-5">
                <div className="flex w-full min-w-0 items-start gap-3.5 sm:w-auto sm:min-w-[240px] sm:flex-1">
                  <IconTile icon={Building2} tone="blue" size="md" />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <h2 className="min-w-0 max-w-full break-words text-lead font-semibold text-secondary-ink sm:truncate">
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
                      Top-level organization · Anchor for business units, teams, cost centers, and
                      directory ownership
                    </p>
                  </div>
                </div>

                {canManageOrgAndBus ? (
                  <div className="flex w-full shrink-0 flex-wrap items-center gap-1.5 sm:w-auto">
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

              {/* Structure-only metric strip */}
              <div className="grid grid-cols-2 gap-3 border-t border-line bg-paper/50 px-5 py-3.5 lg:grid-cols-4">
                <div className="rounded-xl border border-line bg-card px-3.5 py-2.5">
                  <p className="text-caption text-muted">Business units</p>
                  <p className="mt-0.5 font-mono-tabular text-lead font-semibold text-ink">
                    {activeBusInOrg.length.toLocaleString('en-US')}
                  </p>
                  <p className="mt-0.5 text-caption text-mid">
                    {archivedBusInOrg > 0 ? `${archivedBusInOrg} archived` : 'Active units'}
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

                <div className="rounded-xl border border-line bg-card px-3.5 py-2.5">
                  <p className="text-caption text-muted">Governance metadata</p>
                  <p className="mt-0.5 font-mono-tabular text-lead font-semibold text-ink">
                    {activeBusInOrg.length > 0
                      ? `${unitsWithCostCenter}/${activeBusInOrg.length}`
                      : '—'}
                  </p>
                  <p className="mt-0.5 text-caption text-mid">
                    Cost centers · {teamsWithManager}/{allActiveTeamsInOrg.length} managers
                  </p>
                </div>
              </div>

              {/* Quick actions bar (structure actions + cross-links) */}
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
                </div>

                <div className="flex flex-wrap items-center gap-4">
                  <Link
                    to={{ page: 'budgets' }}
                    data-testid={`org-view-budget-${org.orgId}`}
                    className="inline-flex items-center gap-1 text-small font-medium text-mid transition-colors hover:text-ink hover:underline"
                  >
                    View budget
                    <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                  </Link>
                  <Link
                    to={{ page: 'people' }}
                    data-testid={`org-view-people-${org.orgId}`}
                    className="inline-flex items-center gap-1 text-small font-medium text-plot hover:underline"
                  >
                    View in People
                    <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                  </Link>
                </div>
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
                        ? 'Try another name, cost center, or manager email.'
                        : 'Add a business unit to organize teams, cost centers, and unit owners.'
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
                  const buSecondaryCount = bu.teams.reduce(
                    (sum, tm) => sum + (membersByTeam[tm.teamId]?.secondaryCount ?? 0),
                    0,
                  );
                  const buMovedOutNote = formatMovedOutTeamsNote(
                    movedOutTeamsByBuId.get(bu.buId) ?? [],
                  );

                  return (
                    <section
                      key={bu.buId}
                      id={`org-bu-card-${bu.buId}`}
                      data-testid={`bu-card-${bu.buId}`}
                      className={cn(
                        'overflow-hidden rounded-2xl border bg-card shadow-[var(--elevation-card)] transition-colors duration-300',
                        highlightedId === bu.buId
                          ? 'border-plot ring-2 ring-plot/20'
                          : 'border-line',
                      )}
                    >
                      {/* BU Header */}
                      <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:flex-wrap">
                        <div className="flex w-full min-w-0 items-start gap-2.5 sm:w-auto sm:min-w-[220px] sm:flex-1">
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
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              <span
                                className="size-2 shrink-0 rounded-full"
                                style={{ backgroundColor: colorFor('unit', bu.buId) }}
                                aria-hidden="true"
                              />
                              <h3 className="min-w-0 max-w-full break-words text-body font-semibold text-secondary-ink sm:truncate">
                                {bu.name}
                              </h3>
                              {bu.costCenter ? (
                                <span className="rounded-md border border-line bg-paper px-2 py-0.5 font-mono-tabular text-caption text-mid">
                                  {bu.costCenter}
                                </span>
                              ) : (
                                <Chip tone="warn">No cost center</Chip>
                              )}
                              {!bu.active ? <Chip tone="plain">Archived</Chip> : null}
                            </div>

                            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-muted">
                              <span className="truncate">
                                {bu.buAdminEmail ? `Admin: ${bu.buAdminEmail}` : 'No unit admin'}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono-tabular">
                                {pluralize(activeBuTeams.length, 'team')}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span className="inline-flex items-center gap-1.5 font-mono-tabular">
                                <strong className="font-medium text-ink">
                                  {pluralize(bu.userCount, 'primary person', 'primary people')}
                                </strong>
                                {buSecondaryCount > 0 ? (
                                  <span className="rounded-full bg-accent-subtle px-2 py-0.5 font-medium text-plot">
                                    +{buSecondaryCount} secondary
                                  </span>
                                ) : null}
                              </span>
                            </div>
                            {buMovedOutNote ? (
                              <p
                                data-testid={`bu-moved-out-note-${bu.buId}`}
                                className="mt-1 text-caption text-muted"
                              >
                                {buMovedOutNote}
                              </p>
                            ) : null}
                          </div>
                        </div>

                        {/* Direct visible BU actions */}
                        <div className="flex w-full shrink-0 flex-wrap items-center gap-1.5 sm:w-auto">
                          <Link
                            to={{ page: 'budgets' }}
                            data-testid={`bu-view-budget-${bu.buId}`}
                            className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-caption font-medium text-mid transition-colors hover:bg-well hover:text-ink"
                          >
                            View budget
                            <ArrowRight className="size-3" strokeWidth={2} aria-hidden="true" />
                          </Link>

                          <Link
                            to={
                              isTeamManager && currentTeamId
                                ? {
                                    page: 'people',
                                    params: { scopeType: 'team', scopeId: currentTeamId },
                                  }
                                : { page: 'people', params: { scopeType: 'bu', scopeId: bu.buId } }
                            }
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
                              const teamMovedNote = isRecentTeamMove(
                                tm.movedAt,
                                tree.generatedAt,
                                tree.billingMonth,
                              )
                                ? formatMovedTeamNote(tm, buNameById)
                                : null;

                              return (
                                <div
                                  key={tm.teamId}
                                  id={`org-team-row-${tm.teamId}`}
                                  data-testid={`team-row-${tm.teamId}`}
                                  className={cn(
                                    'px-4 py-3.5 pl-6 transition-colors hover:bg-card/80 sm:pl-11',
                                    highlightedId === tm.teamId && 'bg-accent-subtle/40',
                                  )}
                                >
                                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:flex-wrap">
                                    <div className="w-full min-w-0 sm:w-auto sm:min-w-[200px] sm:flex-1">
                                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                                        <span
                                          className={cn(
                                            'size-2 shrink-0 rounded-full',
                                            tm.active ? 'bg-plot' : 'bg-muted',
                                          )}
                                          aria-hidden="true"
                                        />
                                        <span className="min-w-0 max-w-full break-words text-body font-medium text-ink sm:truncate">
                                          {tm.name}
                                        </span>
                                        {tm.active ? (
                                          <Chip tone="good">Active</Chip>
                                        ) : (
                                          <Chip tone="plain">Archived</Chip>
                                        )}
                                        {tm.expiresAt ? (
                                          <Chip tone="warn">
                                            Expires {formatShortDate(tm.expiresAt)}
                                          </Chip>
                                        ) : null}
                                      </div>

                                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-muted">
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
                                      {teamMovedNote ? (
                                        <p
                                          data-testid={`team-moved-note-${tm.teamId}`}
                                          className="mt-1 text-caption text-muted"
                                        >
                                          {teamMovedNote}
                                        </p>
                                      ) : null}
                                    </div>

                                    {/* Direct Team action buttons */}
                                    {canManageTeamInBu(tm.buId) ? (
                                      <div className="flex w-full shrink-0 flex-wrap items-center gap-1.5 sm:w-auto">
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
                                      </div>
                                    ) : null}
                                  </div>

                                  {/* Compact member preview chips & cross-links */}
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

                                    <div className="flex items-center gap-3.5">
                                      <Link
                                        to={{ page: 'budgets' }}
                                        data-testid={`team-view-budget-${tm.teamId}`}
                                        className="inline-flex items-center gap-1 text-caption font-medium text-mid transition-colors hover:text-ink hover:underline"
                                      >
                                        View budget
                                        <ArrowRight
                                          className="size-3"
                                          strokeWidth={2}
                                          aria-hidden="true"
                                        />
                                      </Link>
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
