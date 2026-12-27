import { useMemo } from 'react';
import type { BusinessUnitNode, OrgNode, TeamNode } from '@agy/shared';
import { ChartNoAxesColumn, CirclePlus, Users, type LucideIcon } from 'lucide-react';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import type { TopUpDrawerTarget } from '../TopUpDrawer';
import type { MenuItem } from '../ui/Menu';

const ICONS: Array<[ending: string, icon: LucideIcon]> = [
  ['topup', CirclePlus],
  ['costs', ChartNoAxesColumn],
  ['users', Users],
];
const withIcons = (items: MenuItem[]): MenuItem[] =>
  items.map((item) => ({ ...item, icon: ICONS.find(([ending]) => item.id.endsWith(ending))?.[1] }));

/** Budget-only row menus for the organization, each business unit, and each team. */
export function useBudgetMenus({
  primaryOrg,
  setTopUpTarget,
}: {
  primaryOrg: OrgNode | null;
  setTopUpTarget: (target: TopUpDrawerTarget) => void;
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
    const items: MenuItem[] = [];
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
    items.push(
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
        id: 'org-users',
        label: 'View user caps',
        onSelect: () => navigate({ page: 'budgets', view: 'users' }),
      },
    );
    return withIcons(items);
  }, [primaryOrg, navigate, isOrgAdmin, can.canIssueEmergencyTopUp, setTopUpTarget]);

  function buildUnitMenuItems(bu: BusinessUnitNode): MenuItem[] {
    const items: MenuItem[] = [];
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
    } else if (isBuAdmin && (!currentBuId || bu.buId === currentBuId)) {
      items.push({
        id: 'bu-request-topup',
        label: 'Request budget top-up',
        onSelect: () =>
          setTopUpTarget({
            mode: 'request',
            scopeType: 'bu',
            scopeId: bu.buId,
            scopeName: bu.name,
            requesterUserId: userId ?? undefined,
            monthlySpendUsd: bu.monthlySpendUsd,
            effectiveLimitUsd: bu.effectiveLimitUsd,
            monthlyUncapped: bu.policy.monthlyUncapped,
            activeTopupUsd: bu.activeTopupUsd,
            status: bu.status,
          }),
      });
    }
    if (!isTeamManager) {
      items.push({
        id: 'bu-costs',
        label: 'View costs',
        onSelect: () =>
          navigate({ page: 'costs', params: { scopeType: 'bu', scopeId: bu.buId } }),
      });
    }
    items.push({
      id: 'bu-users',
      label: 'View user caps',
      onSelect: () =>
        navigate({ page: 'budgets', view: 'users', params: { scopeType: 'bu', scopeId: bu.buId } }),
    });
    return withIcons(items);
  }

  function buildTeamMenuItems(tm: TeamNode): MenuItem[] {
    const items: MenuItem[] = [];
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
    if (canInspectTeamUsage(tm)) {
      items.push({
        id: 'team-costs',
        label: 'View costs',
        onSelect: () =>
          navigate({ page: 'costs', params: { scopeType: 'team', scopeId: tm.teamId } }),
      });
    }
    items.push({
      id: 'team-users',
      label: 'View user caps',
      onSelect: () =>
        navigate({ page: 'budgets', view: 'users', params: { scopeType: 'team', scopeId: tm.teamId } }),
    });
    return withIcons(items);
  }

  return { orgMenuItems, buildUnitMenuItems, buildTeamMenuItems, canManageTeamInBu, canManageOrgAndBus };
}
