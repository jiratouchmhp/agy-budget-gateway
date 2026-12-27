import { useMemo } from 'react';
import { useSession } from '../../session';
import { TopUpDrawer, type TopUpDrawerTarget } from '../TopUpDrawer';

/**
 * Legacy wrapper preserved for backwards compatibility; delegates directly to the unified `TopUpDrawer`.
 */
export function BudgetRequestDrawer({
  mode,
  onClose,
  onSaved,
}: {
  mode: 'request' | 'emergency';
  onClose: () => void;
  onSaved: () => void;
}) {
  const { role, userId, email, buId, teamId, tree, reloadTree, refreshInbox } = useSession();

  const target = useMemo<TopUpDrawerTarget>(() => {
    const isBuAdmin = role === 'bu_admin';
    const isTeamManager = role === 'team_manager';
    const units = (tree?.organizations?.[0]?.businessUnits ?? []).filter(
      (b) => !isBuAdmin || !buId || b.buId === buId,
    );
    const firstTeam =
      isTeamManager && teamId
        ? units.flatMap((b) => b.teams).find((t) => t.teamId === teamId)
        : units[0]?.teams[0];

    return {
      mode,
      allowScopePicker: true,
      scopeType: firstTeam ? 'team' : 'user',
      scopeId: firstTeam ? firstTeam.teamId : '',
      scopeName: firstTeam ? firstTeam.name : 'Select person or team…',
      requesterUserId: userId ?? undefined,
    };
  }, [mode, role, tree, buId, teamId, userId]);

  return (
    <TopUpDrawer
      target={target}
      userRole={role}
      currentUserId={userId}
      currentBuId={buId}
      currentTeamId={teamId}
      currentEmail={email}
      tree={tree}
      onClose={onClose}
      onCompleted={() => {
        refreshInbox();
        if (mode === 'emergency') void reloadTree();
        onSaved();
      }}
    />
  );
}
