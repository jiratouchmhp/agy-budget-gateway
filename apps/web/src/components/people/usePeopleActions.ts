import { useState } from 'react';
import type { UserRole } from '@agy/shared';
import { bulkAssignUsers, revokeUser, updateUser } from '../../api/client';
import { pluralize } from '../../utils/format';
import type { DirectoryPerson } from '../budgets/budgetsUtils';
import { useToast } from '../ToastProvider';

export type ConfirmAction =
  | { kind: 'single_suspend'; user: DirectoryPerson }
  | { kind: 'single_offboard'; user: DirectoryPerson }
  | { kind: 'bulk_status'; status: 'suspended' | 'offboarded'; count: number }
  | null;

/** Changes to one person or to everyone selected. Suspending and leaving are confirmed first. */
export function usePeopleActions({
  selectedIds,
  refresh,
  onBulkDone,
}: {
  selectedIds: string[];
  /** Loads the page again, and the Inbox when the change can close an item there. */
  refresh: (withInbox?: boolean) => Promise<void>;
  onBulkDone: () => void;
}) {
  const { pushToast } = useToast();
  const [actionBusy, setActionBusy] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);

  async function handleBulkAssign(
    payload:
      | { targetTeamId: string }
      | { targetRole: UserRole }
      | { targetStatus: 'suspended' | 'offboarded' },
    titlePrefix: string,
  ) {
    const userIds = selectedIds;
    if (userIds.length === 0) return;
    setActionBusy(true);
    try {
      const res = await bulkAssignUsers({ userIds, ...payload });
      if (res.updatedCount === 0 && res.skippedCount > 0) {
        pushToast({
          variant: 'warning',
          title: 'No people were updated',
          description:
            res.skippedReasons[0]?.reason ??
            `${pluralize(res.skippedCount, 'person', 'people')} skipped.`,
        });
      } else {
        pushToast({
          variant: res.skippedCount > 0 ? 'warning' : 'success',
          title: `${titlePrefix} (${pluralize(res.updatedCount, 'person', 'people')})`,
          description:
            res.skippedCount > 0
              ? `${pluralize(res.skippedCount, 'person', 'people')} skipped (${res.skippedReasons[0]?.reason ?? 'restricted'}).`
              : 'Changes apply right away.',
        });
      }
      setConfirmAction(null);
      onBulkDone();
      await refresh(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update selected people',
        description: err instanceof Error ? err.message : 'Try again.',
      });
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSingleSuspend(user: DirectoryPerson) {
    setActionBusy(true);
    try {
      await updateUser(user.userId, { status: 'suspended' });
      pushToast({
        variant: 'warning',
        title: `Suspended ${user.displayName}`,
        description: 'Their access is paused. You can restore access any time.',
      });
      setConfirmAction(null);
      await refresh(false);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not suspend access',
        description: err instanceof Error ? err.message : 'Try again.',
      });
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSingleOffboard(user: DirectoryPerson) {
    setActionBusy(true);
    try {
      const res = await revokeUser(user.userId, {
        reason: 'Marked as left company from People',
        offboard: true,
      });
      pushToast({
        variant: 'warning',
        title: `Marked ${user.displayName} as left the company`,
        description:
          res.revokedKeysCount > 0
            ? `Revoked ${pluralize(res.revokedKeysCount, 'active key')}. Past spend stays in reports.`
            : 'Access stopped and past spend stays in reports.',
      });
      setConfirmAction(null);
      await refresh(false);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update account',
        description: err instanceof Error ? err.message : 'Try again.',
      });
    } finally {
      setActionBusy(false);
    }
  }

  async function handleRestoreUser(user: DirectoryPerson) {
    setActionBusy(true);
    try {
      await updateUser(user.userId, { status: 'active' });
      pushToast({
        variant: 'success',
        title: `Restored access for ${user.displayName}`,
      });
      await refresh(false);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not restore access',
        description: err instanceof Error ? err.message : 'Try again.',
      });
    } finally {
      setActionBusy(false);
    }
  }

  /** Runs what the open confirmation asks for. */
  function confirm() {
    if (!confirmAction) return;
    if (confirmAction.kind === 'single_suspend') void handleSingleSuspend(confirmAction.user);
    else if (confirmAction.kind === 'single_offboard') void handleSingleOffboard(confirmAction.user);
    else void handleBulkAssign({ targetStatus: confirmAction.status }, confirmAction.status === 'suspended' ? 'Suspended people' : 'Marked people as left the company');
  }

  return { actionBusy, confirmAction, setConfirmAction, confirm, handleBulkAssign, handleRestoreUser };
}
