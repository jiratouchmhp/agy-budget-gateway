import {
  ChartNoAxesColumn,
  CirclePause,
  Gauge,
  History,
  KeyRound,
  LogOut,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import type { DirectoryPerson } from '../budgets/budgetsUtils';
import type { EntityDrawerState } from '../CreateEntityDrawer';
import type { ScopeDeleteTarget } from '../ScopeDeleteModal';
import type { TopUpDrawerTarget } from '../TopUpDrawer';
import type { MenuItem } from '../ui/Menu';
import { rememberScopedPerson } from '../ui/ScopeBar';
import type { ConfirmAction } from './usePeopleActions';

/** Overflow row actions for a person in the directory, filtered by the signed-in role. */
export function usePersonMenu({
  canViewIdentity,
  openIdentitiesDrawer,
  setDeleteTarget,
  setConfirmAction,
  onOffboardUser,
  onRehireUser,
}: {
  canViewIdentity: boolean;
  openIdentitiesDrawer: (person: DirectoryPerson) => void;
  /** @deprecated Editing is now the primary visible row button via PersonDrawer. */
  setEntityDrawer?: (state: EntityDrawerState) => void;
  /** @deprecated Top-up requests and grants moved to Budgets → User caps. */
  setTopUpTarget?: (target: TopUpDrawerTarget) => void;
  setDeleteTarget: (target: ScopeDeleteTarget) => void;
  setConfirmAction: (action: ConfirmAction) => void;
  onOffboardUser: (person: DirectoryPerson) => void;
  onRehireUser: (person: DirectoryPerson) => void;
}) {
  const { navigate } = useRoute();
  const { can } = useSession();

  function openSpend(u: DirectoryPerson) {
    rememberScopedPerson({
      userId: u.userId,
      displayName: u.displayName,
      email: u.email,
      orgId: u.orgId,
      buId: u.buId,
      buName: u.buName,
      teamId: u.teamId,
      teamName: u.teamName,
    });
    navigate({ page: 'costs', params: { scopeType: 'user', scopeId: u.userId } });
  }

  return function buildPersonMenu(
    u: DirectoryPerson,
    opts: {
      isSelf?: boolean;
      canManageThisUser: boolean;
      canEmergencyTopUpUser?: boolean;
      canRequestTopUpUser?: boolean;
    },
  ): MenuItem[] {
    const items: MenuItem[] = [];

    if (canViewIdentity) {
      items.push({
        id: 'identities',
        icon: KeyRound,
        label: u.identityConflict ? 'Resolve sign-in conflict' : 'Sign-in identities',
        onSelect: () => openIdentitiesDrawer(u),
      });
    }

    if (can.canViewOrgAndFinops) {
      items.push({
        id: 'manage-cap',
        icon: Gauge,
        label: 'Manage cap in Budgets',
        onSelect: () =>
          navigate({
            page: 'budgets',
            view: 'users',
            params: { q: u.email },
          }),
      });
      items.push({
        id: 'see-spend',
        icon: ChartNoAxesColumn,
        label: 'View spend',
        onSelect: () => openSpend(u),
      });
    }

    if (can.canViewAdminAudit) {
      items.push({
        id: 'view-audit-history',
        icon: History,
        label: 'View audit history',
        onSelect: () =>
          navigate({
            page: 'audit',
            view: 'changes',
            params: { q: u.email },
          }),
      });
    }

    if (opts.canManageThisUser) {
      if (u.userStatus === 'active') {
        items.push({
          id: 'suspend',
          icon: CirclePause,
          label: 'Suspend',
          onSelect: () => setConfirmAction({ kind: 'single_suspend', user: u }),
        });
        items.push({
          id: 'offboard',
          icon: LogOut,
          label: 'Offboard user',
          onSelect: () => onOffboardUser(u),
        });
      } else {
        items.push({
          id: 'restore',
          icon: RotateCcw,
          label: 'Restore access',
          onSelect: () => onRehireUser(u),
        });
      }
      items.push({
        id: 'delete',
        icon: Trash2,
        label: 'Delete permanently',
        danger: true,
        onSelect: () => setDeleteTarget({ kind: 'user', user: u }),
      });
    } else if (opts.isSelf && can.canManageUsers && u.userStatus === 'active') {
      items.push({
        id: 'offboard-self-protected',
        icon: LogOut,
        label: 'Offboard user',
        hint: 'Protected — you cannot offboard your own account.',
        disabled: true,
      });
    }

    return items;
  };
}
