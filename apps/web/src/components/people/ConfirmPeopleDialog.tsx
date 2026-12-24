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
            ? `Mark ${action.user.displayName} as left the company?`
            : action.status === 'suspended'
              ? `Suspend ${pluralize(action.count, 'person', 'people')}?`
              : `Mark ${pluralize(action.count, 'person', 'people')} as left the company?`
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
                : 'Mark as left company'}
          </button>
        </>
      }
    >
      <p className="text-body text-mid">
        {action.kind === 'single_suspend'
          ? `This pauses access for ${action.user.displayName} (${action.user.email}) right away. You can restore access any time.`
          : action.kind === 'single_offboard'
            ? `This stops access for ${action.user.displayName} (${action.user.email}) and revokes their active keys right away. Their past spend stays in reports.`
            : action.status === 'suspended'
              ? `This pauses access for ${pluralize(action.count, 'selected person', 'selected people')} right away. You can restore access any time.`
              : `This stops access for ${pluralize(action.count, 'selected person', 'selected people')} and revokes their active keys right away. Past spend stays in reports.`}
      </p>
    </Dialog>
  );
}
