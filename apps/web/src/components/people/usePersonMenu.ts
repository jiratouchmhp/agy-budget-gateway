import { Activity, ChartNoAxesColumn, CirclePause, CirclePlus, History, KeyRound, LogOut, Pencil, RotateCcw, Trash2, Wrench } from 'lucide-react';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import type { DirectoryPerson } from '../budgets/budgetsUtils';
import type { EntityDrawerState } from '../CreateEntityDrawer';
import type { ScopeDeleteTarget } from '../ScopeDeleteModal';
import type { TopUpDrawerTarget } from '../TopUpDrawer';
import type { MenuItem } from '../ui/Menu';
import { rememberScopedPerson } from '../ui/ScopeBar';
import type { ConfirmAction } from './usePeopleActions';

/** The row menu of a person, with only what the signed-in person may do. */
export function usePersonMenu({
  canViewIdentity,
  openIdentitiesDrawer,
  setEntityDrawer,
  setTopUpTarget,
  setDeleteTarget,
  setConfirmAction,
  onOffboardUser,
  onRehireUser,
}: {
  canViewIdentity: boolean;
  openIdentitiesDrawer: (person: DirectoryPerson) => void;
  setEntityDrawer: (state: EntityDrawerState) => void;
  setTopUpTarget: (target: TopUpDrawerTarget) => void;
  setDeleteTarget: (target: ScopeDeleteTarget) => void;
  setConfirmAction: (action: ConfirmAction) => void;
  onOffboardUser: (person: DirectoryPerson) => void;
  onRehireUser: (person: DirectoryPerson) => void;
}) {
  const { navigate } = useRoute();
  const { userId: currentUserId, can } = useSession();

  function inspectPerson(u: DirectoryPerson, view?: string) {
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
    navigate({ page: 'costs', view, params: { scopeType: 'user', scopeId: u.userId } });
  }

  return function buildPersonMenu(
    u: DirectoryPerson,
    opts: {
      isSelf?: boolean;
      canManageThisUser: boolean;
      canEmergencyTopUpUser: boolean;
      canRequestTopUpUser: boolean;
    },
  ): MenuItem[] {
    const items: MenuItem[] = [
      {
        id: 'see-costs',
        icon: ChartNoAxesColumn,
        label: 'View costs',
        onSelect: () => inspectPerson(u),
      },
      ...(can.canViewFinopsAndToolAudit
        ? [
            {
              id: 'see-tools',
              icon: Wrench,
              label: 'Tool calls',
              onSelect: () => inspectPerson(u, 'tools'),
            },
          ]
        : []),
      {
        id: 'see-diagnostics',
        icon: Activity,
        label: 'Diagnostics',
        onSelect: () => inspectPerson(u, 'deep-dive'),
      },
      ...(can.canViewAdminAudit
        ? [
            {
              id: 'view-audit-history',
              icon: History,
              label: 'View audit history',
              onSelect: () =>
                navigate({
                  page: 'audit',
                  view: 'changes',
                  params: { q: u.email },
                }),
            },
          ]
        : []),
    ];

    if (opts.canManageThisUser) {
      items.push({
        id: 'edit-details',
        icon: Pencil,
        label: 'Edit details',
        onSelect: () => setEntityDrawer({ kind: 'edit-user', user: u }),
      });
    }

    if (canViewIdentity) {
      items.push({
        id: 'identities',
        icon: KeyRound,
        label: u.identityConflict ? 'Resolve sign-in conflict' : 'Sign-in identities',
        onSelect: () => openIdentitiesDrawer(u),
      });
    }

    if (opts.canEmergencyTopUpUser || opts.canRequestTopUpUser) {
      items.push({
        id: 'topup',
        icon: CirclePlus,
        label: opts.canEmergencyTopUpUser ? 'Grant budget top-up' : 'Request budget top-up',
        onSelect: () =>
          setTopUpTarget({
            mode: opts.canEmergencyTopUpUser ? 'emergency' : 'request',
            scopeType: 'user',
            scopeId: u.userId,
            scopeName: u.displayName,
            targetUserRole: u.role,
            requesterUserId: currentUserId ?? undefined,
            monthlySpendUsd: u.monthlySpendUsd,
            effectiveLimitUsd: u.effectiveLimitUsd,
            monthlyUncapped: u.monthlyUncapped || u.policy.monthlyUncapped,
            activeTopupUsd: u.activeTopupUsd,
            status: u.effectiveStatus ?? u.status,
          }),
      });
    }

    if (opts.canManageThisUser) {
      if (u.userStatus === 'active') {
        items.push({
          id: 'suspend',
          icon: CirclePause,
          label: 'Suspend access',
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
        label: 'Delete account permanently',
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
