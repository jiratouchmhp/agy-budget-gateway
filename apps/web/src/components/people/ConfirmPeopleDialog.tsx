import { UserX } from 'lucide-react';
import { pluralize } from '../../utils/format';
import { Dialog } from '../ui/Dialog';
import type { ConfirmAction } from './usePeopleActions';

/** Asks before someone loses access. */
export function ConfirmPeopleDialog({
  action,
  busy,
  onClose,
  onConfirm,
}: {
  action: NonNullable<ConfirmAction>;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      title={
        action.kind === 'single_suspend'
          ? `Suspend ${action.user.displayName}?`
          : action.kind === 'single_offboard'
            ? `Offboard ${action.user.displayName}?`
            : action.status === 'suspended'
              ? `Suspend ${pluralize(action.count, 'person', 'people')}?`
              : `Offboard ${pluralize(action.count, 'person', 'people')}?`
      }
      busy={busy}
      icon={UserX}
      tone="warn"
      onClose={onClose}
      testId="people-confirm-status-dialog"
      footer={
        <>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="ledger-btn-secondary"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="people-confirm-status-btn"
            disabled={busy}
            onClick={onConfirm}
            className="ledger-btn-danger"
          >
            {busy
              ? 'Saving…'
              : action.kind === 'single_suspend' ||
                  (action.kind === 'bulk_status' &&
                    action.status === 'suspended')
                ? 'Suspend access'
                : action.kind === 'single_offboard'
                  ? 'Offboard user'
                  : 'Offboard selected'}
          </button>
        </>
      }
    >
      <p className="text-body text-mid">
        {action.kind === 'single_suspend'
          ? `This pauses access for ${action.user.displayName} (${action.user.email}) immediately. Access can be restored at any time.`
          : action.kind === 'single_offboard'
            ? `This revokes access and active keys for ${action.user.displayName} (${action.user.email}) immediately. Historical spend remains in reports.`
            : action.status === 'suspended'
              ? `This pauses access for ${pluralize(action.count, 'selected person', 'selected people')} immediately. Access can be restored at any time.`
              : `This revokes access and active keys for ${pluralize(action.count, 'selected person', 'selected people')} immediately. Historical spend remains in reports.`}
      </p>
    </Dialog>
  );
}
