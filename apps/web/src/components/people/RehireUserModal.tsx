import type { UserRole, UserStatus, UserStatusSource } from '@agy/shared';
import { RotateCcw } from 'lucide-react';
import { formatRoleLabel, pluralize } from '../../utils/format';
import { Callout } from '../ui/Callout';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { Face } from '../ui/Face';
import { formatStatusSourceMeta } from './offboardingMeta';

export interface RehireUserSummary {
  userId: string;
  displayName: string;
  email: string;
  teamName?: string;
  buName?: string;
  role: UserRole;
  userStatus: UserStatus;
  statusSource?: UserStatusSource;
  offboardedReason?: string | null;
}

export type RehireTarget =
  | { kind: 'single'; user: RehireUserSummary }
  | { kind: 'bulk'; users: readonly RehireUserSummary[] };

export interface RehireUserModalProps {
  target: RehireTarget | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

/**
 * Guided confirmation dialog for restoring or rehiring one or more suspended/offboarded users.
 * Confirms primary team & role on return and explains fresh IDE extension re-enrollment.
 */
export function RehireUserModal({ target, busy, onClose, onConfirm }: RehireUserModalProps) {
  if (!target) return null;

  const isBulk = target.kind === 'bulk';
  const inactiveUsers = isBulk
    ? target.users.filter((u) => u.userStatus !== 'active')
    : [target.user];
  const alreadyActiveCount = isBulk ? target.users.length - inactiveUsers.length : 0;

  const title = isBulk
    ? `Restore ${pluralize(inactiveUsers.length, 'person', 'people')}?`
    : target.user.userStatus === 'offboarded'
      ? `Rehire ${target.user.displayName}?`
      : `Restore ${target.user.displayName}?`;

  const confirmLabel = busy
    ? 'Restoring…'
    : isBulk
      ? `Restore ${pluralize(inactiveUsers.length, 'person', 'people')}`
      : target.user.userStatus === 'offboarded'
        ? 'Restore & rehire'
        : 'Restore access';

  return (
    <Dialog
      title={title}
      icon={RotateCcw}
      tone="good"
      size="md"
      busy={busy}
      onClose={onClose}
      testId="rehire-user-modal"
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
            data-testid="btn-confirm-rehire-user"
            disabled={busy || inactiveUsers.length === 0}
            onClick={onConfirm}
            className="ledger-btn-primary"
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        {target.kind === 'single' ? (
          <div
            data-testid="rehire-single-summary"
            className="rounded-xl border border-line bg-paper/70 p-3.5"
          >
            <div className="flex items-center gap-3">
              <Face name={target.user.displayName} size={38} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <p className="truncate text-body font-semibold text-ink">
                    {target.user.displayName}
                  </p>
                  <Chip tone={target.user.userStatus === 'suspended' ? 'warn' : 'plain'}>
                    {target.user.userStatus === 'suspended' ? 'Suspended' : 'Offboarded'}
                  </Chip>
                  {target.user.userStatus !== 'active' ? (
                    <Chip tone={formatStatusSourceMeta(target.user).tone}>
                      {formatStatusSourceMeta(target.user).label}
                    </Chip>
                  ) : null}
                </div>
                <p className="truncate text-small text-muted" title={target.user.email}>
                  {target.user.email}
                </p>
              </div>
            </div>

            <dl className="mt-3 grid grid-cols-2 gap-3 border-t border-line pt-3">
              <div>
                <dt className="text-caption text-muted">Primary team on return</dt>
                <dd
                  data-testid="rehire-return-team"
                  className="text-small font-semibold text-ink"
                >
                  {target.user.teamName || 'Assigned team'}
                  {target.user.buName ? (
                    <span className="block text-caption font-normal text-muted">
                      {target.user.buName}
                    </span>
                  ) : null}
                </dd>
              </div>
              <div>
                <dt className="text-caption text-muted">Role on return</dt>
                <dd
                  data-testid="rehire-return-role"
                  className="text-small font-semibold text-ink"
                >
                  {formatRoleLabel(target.user.role)}
                </dd>
              </div>
            </dl>
          </div>
        ) : (
          <div data-testid="rehire-bulk-summary" className="space-y-2.5">
            <p className="text-body text-mid">
              Restoring{' '}
              <strong className="font-semibold text-ink">
                {pluralize(inactiveUsers.length, 'person', 'people')}
              </strong>{' '}
              to their existing primary team and role.
              {alreadyActiveCount > 0
                ? ` ${pluralize(alreadyActiveCount, 'already-active person', 'already-active people')} will be skipped.`
                : ''}
            </p>
            {inactiveUsers.length > 0 ? (
              <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card">
                {inactiveUsers.slice(0, 5).map((u) => (
                  <li
                    key={u.userId}
                    className="flex items-center justify-between gap-2 px-3 py-2 text-small"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-ink">{u.displayName}</p>
                      <p className="truncate text-caption text-muted">
                        {u.teamName || 'Assigned team'} · {formatRoleLabel(u.role)}
                      </p>
                    </div>
                    <Chip tone={u.userStatus === 'suspended' ? 'warn' : 'plain'}>
                      {u.userStatus === 'suspended' ? 'Suspended' : 'Offboarded'}
                    </Chip>
                  </li>
                ))}
                {inactiveUsers.length > 5 ? (
                  <li className="px-3 py-2 text-caption text-muted">
                    +{inactiveUsers.length - 5} more selected
                  </li>
                ) : null}
              </ul>
            ) : null}
          </div>
        )}

        <Callout
          tone="info"
          testId="rehire-fresh-enrollment-note"
          title="Previous credentials stay revoked"
        >
          <p className="text-mid">
            Revoked devices, API keys, and admin tokens are never reactivated. Once restored,{' '}
            {isBulk ? 'returning users enroll fresh' : 'this person enrolls fresh'} using their IDE
            extension.
          </p>
        </Callout>
      </div>
    </Dialog>
  );
}
