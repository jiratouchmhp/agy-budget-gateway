import { useMemo } from 'react';
import type { BusinessUnitNode, OrgNode, TeamNode } from '@agy/shared';
import { ChartNoAxesColumn, CirclePlus, Pencil, Trash2, UserPlus, Users, type LucideIcon } from 'lucide-react';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import type { AssignMembersTarget } from '../AssignMembersDrawer';
import type { EntityDrawerState } from '../CreateEntityDrawer';
import type { ScopeDeleteTarget } from '../ScopeDeleteModal';
import type { TopUpDrawerTarget } from '../TopUpDrawer';
import type { MenuItem } from '../ui/Menu';
import type { FlatTeam } from './budgetsUtils';

const ICONS: Array<[ending: string, icon: LucideIcon]> = [
  ['costs', ChartNoAxesColumn],
  ['people', Users],
  ['topup', CirclePlus],
  ['edit', Pencil],
  ['assign', UserPlus],
  ['delete', Trash2],
];
const withIcons = (items: MenuItem[]): MenuItem[] =>
  items.map((item) => ({ ...item, icon: ICONS.find(([ending]) => item.id.endsWith(ending))?.[1] }));

/** What the signed-in person may do with the organization, a unit and a team, as row menus. */
export function useBudgetMenus({
  primaryOrg,
  activeBusinessUnits,
  activeTeamsInScope,
  setEntityDrawer,
  setTopUpTarget,
  setDeleteTarget,
  setAssignTarget,
}: {
  primaryOrg: OrgNode | null;
  activeBusinessUnits: BusinessUnitNode[];
  activeTeamsInScope: FlatTeam[];
  setEntityDrawer: (state: EntityDrawerState) => void;
  setTopUpTarget: (target: TopUpDrawerTarget) => void;
  setDeleteTarget: (target: ScopeDeleteTarget) => void;
  setAssignTarget: (target: AssignMembersTarget) => void;
}) {
  const { navigate } = useRoute();
  const { role, can, userId, buId: currentBuId, teamId: userTeamId } = useSession();
  const isOrgAdmin = role === 'org_admin';
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';
  const canManageOrgAndBus = isOrgAdmin && can.canManageOrgAndBus;

  const canManageTeamInBu = (unitId: string) => isOrgAdmin || (isBuAdmin && (!currentBuId || unitId === currentBuId));
  const canInspectTeamUsage = (tm: { buId: string; teamId: string }) =>
    isOrgAdmin ||
    role === 'finops_viewer' ||
    (isBuAdmin && (!currentBuId || tm.buId === currentBuId)) ||
    (isTeamManager && Boolean(userTeamId) && tm.teamId === userTeamId);

  const orgMenuItems = useMemo<MenuItem[]>(() => {
    if (!primaryOrg) return [];
    const items: MenuItem[] = [
      {
        id: 'org-costs',
        label: 'View costs',
        onSelect: () =>
          navigate({
            page: 'costs',
            params: { scopeType: 'org', scopeId: primaryOrg.orgId },
          }),
      },
      {
        id: 'org-people',
        label: 'View people',
        onSelect: () => navigate({ page: 'people' }),
      },
    ];
    if (isOrgAdmin && can.canIssueEmergencyTopUp) {
      items.push({
        id: 'org-topup',
        label: 'Grant budget top-up',
        onSelect: () =>
          setTopUpTarget({
            mode: 'emergency',
            scopeType: 'org',
            scopeId: primaryOrg.orgId,
            scopeName: primaryOrg.name,
            monthlySpendUsd: primaryOrg.monthlySpendUsd,
            effectiveLimitUsd: primaryOrg.effectiveLimitUsd,
            monthlyUncapped: primaryOrg.policy.monthlyUncapped,
            activeTopupUsd: primaryOrg.activeTopupUsd,
            status: primaryOrg.status,
          }),
      });
    }
    if (canManageOrgAndBus) {
      items.push({
        id: 'org-edit',
        label: 'Edit details',
        onSelect: () => setEntityDrawer({ kind: 'edit-org', org: primaryOrg }),
      });
    }
    return withIcons(items);
  }, [primaryOrg, navigate, isOrgAdmin, can.canIssueEmergencyTopUp, canManageOrgAndBus, setTopUpTarget, setEntityDrawer]);

  function buildUnitMenuItems(bu: BusinessUnitNode): MenuItem[] {
    const items: MenuItem[] = [];
    if (!isTeamManager) {
      items.push({
        id: 'bu-costs',
        label: 'View costs',
        onSelect: () =>
          navigate({ page: 'costs', params: { scopeType: 'bu', scopeId: bu.buId } }),
      });
    }
    items.push({
      id: 'bu-people',
      label: 'View people',
      onSelect: () =>
        navigate({ page: 'people', params: { scopeType: 'bu', scopeId: bu.buId } }),
    });
    if (isOrgAdmin && can.canIssueEmergencyTopUp) {
      items.push({
        id: 'bu-topup',
        label: 'Grant budget top-up',
        onSelect: () =>
          setTopUpTarget({
            mode: 'emergency',
            scopeType: 'bu',
            scopeId: bu.buId,
            scopeName: bu.name,
            monthlySpendUsd: bu.monthlySpendUsd,
            effectiveLimitUsd: bu.effectiveLimitUsd,
            monthlyUncapped: bu.policy.monthlyUncapped,
            activeTopupUsd: bu.activeTopupUsd,
            status: bu.status,
          }),
      });
    }
    if (canManageOrgAndBus) {
      items.push({
        id: 'bu-edit',
        label: 'Edit details',
        onSelect: () => setEntityDrawer({ kind: 'edit-bu', bu }),
      });
      const cannotDelete = bu.active && activeBusinessUnits.length <= 1;
      items.push({
        id: 'bu-delete',
        label: 'Delete business unit',
        hint: cannotDelete ? 'Cannot delete the only active business unit' : undefined,
        disabled: cannotDelete,
        danger: true,
        onSelect: () =>
          setDeleteTarget({
            kind: 'bu',
            bu,
            alternateBus: activeBusinessUnits.filter((alt) => alt.buId !== bu.buId),
          }),
      });
    }
    return withIcons(items);
  }

  function buildTeamMenuItems(tm: TeamNode, bu: BusinessUnitNode): MenuItem[] {
    const items: MenuItem[] = [];
    if (canInspectTeamUsage(tm)) {
      items.push({
        id: 'team-costs',
        label: 'View costs',
        onSelect: () =>
          navigate({ page: 'costs', params: { scopeType: 'team', scopeId: tm.teamId } }),
      });
    }
    items.push({
      id: 'team-people',
      label: 'View people',
      onSelect: () =>
        navigate({ page: 'people', params: { scopeType: 'team', scopeId: tm.teamId } }),
    });
    if (canManageTeamInBu(tm.buId) && can.canIssueEmergencyTopUp) {
      items.push({
        id: 'team-topup',
        label: 'Grant budget top-up',
        onSelect: () =>
          setTopUpTarget({
            mode: 'emergency',
            scopeType: 'team',
            scopeId: tm.teamId,
            scopeName: tm.name,
            monthlySpendUsd: tm.monthlySpendUsd,
            effectiveLimitUsd: tm.effectiveLimitUsd,
            monthlyUncapped: tm.policy.monthlyUncapped,
            activeTopupUsd: tm.activeTopupUsd,
            status: tm.status,
          }),
      });
    } else if (isTeamManager && userTeamId === tm.teamId) {
      items.push({
        id: 'team-request-topup',
        label: 'Request budget top-up',
        onSelect: () =>
          setTopUpTarget({
            mode: 'request',
            scopeType: 'team',
            scopeId: tm.teamId,
            scopeName: tm.name,
            requesterUserId: userId ?? undefined,
            monthlySpendUsd: tm.monthlySpendUsd,
            effectiveLimitUsd: tm.effectiveLimitUsd,
            monthlyUncapped: tm.policy.monthlyUncapped,
            activeTopupUsd: tm.activeTopupUsd,
            status: tm.status,
          }),
      });
    }
    if (canManageTeamInBu(tm.buId)) {
      items.push({
        id: 'team-edit',
        label: 'Edit details',
        onSelect: () => setEntityDrawer({ kind: 'edit-team', team: tm }),
      });
      items.push({
        id: 'team-assign',
        label: 'Assign members',
        hint: !tm.active ? 'Restore team before adding members' : undefined,
        disabled: !tm.active,
        onSelect: () => setAssignTarget({ team: tm, buName: bu.name }),
      });
      const cannotDelete = tm.active && activeTeamsInScope.length <= 1;
      items.push({
        id: 'team-delete',
        label: 'Delete team',
        hint: cannotDelete ? 'Cannot delete the only active team' : undefined,
        disabled: cannotDelete,
        danger: true,
        onSelect: () =>
          setDeleteTarget({
            kind: 'team',
            team: tm,
            alternateTeams: activeTeamsInScope
              .filter((alt) => alt.teamId !== tm.teamId)
              .map((alt) => ({
                teamId: alt.teamId,
                name: alt.name,
                buName: alt.buName,
              })),
          }),
      });
    }
    return withIcons(items);
  }

  return { orgMenuItems, buildUnitMenuItems, buildTeamMenuItems, canManageTeamInBu, canManageOrgAndBus };
}
