import { useEffect, useState } from 'react';
import type { BusinessUnitNode, TeamNode, UserNode } from '@agy/shared';
import { Trash2 } from 'lucide-react';
import { deleteBusinessUnit, deleteTeam, deleteUser } from '../api/client';
import { formatRoleLabel, pluralize } from '../utils/format';
import { useToast } from './ToastProvider';
import { Dialog } from './ui/Dialog';

export type ScopeDeleteTarget =
  | { kind: 'bu'; bu: BusinessUnitNode; alternateBus: BusinessUnitNode[] }
  | {
      kind: 'team';
      team: TeamNode;
      alternateTeams: Array<{ teamId: string; name: string; buName: string }>;
    }
  | { kind: 'user'; user: UserNode }
  | null;

interface ScopeDeleteModalProps {
  target: ScopeDeleteTarget;
  onClose: () => void;
  onDeleted: () => void;
}

export function ScopeDeleteModal({ target, onClose, onDeleted }: ScopeDeleteModalProps) {
  const { pushToast } = useToast();
  const [reassignId, setReassignId] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) return;
    setError(null);
    setDeleting(false);
    if (target.kind === 'bu') {
      const needsReassign = target.bu.teamCount > 0 || target.bu.userCount > 0;
      setReassignId(needsReassign ? (target.alternateBus[0]?.buId ?? '') : '');
    } else if (target.kind === 'team') {
      const requiresReassign = target.team.userCount > 0;
      setReassignId(requiresReassign ? (target.alternateTeams[0]?.teamId ?? '') : '');
    } else {
      setReassignId('');
    }
  }, [target]);

  if (!target) return null;

  const unitNeedsReassign =
    target.kind === 'bu' && (target.bu.teamCount > 0 || target.bu.userCount > 0);
  const teamRequiresReassign = target.kind === 'team' && target.team.userCount > 0;

  const missingRequiredTarget =
    (unitNeedsReassign && !reassignId) || (teamRequiresReassign && !reassignId);

  async function handleConfirm() {
    if (!target || missingRequiredTarget) return;
    setError(null);
    setDeleting(true);

    try {
      if (target.kind === 'bu') {
        const res = await deleteBusinessUnit(
          target.bu.buId,
          unitNeedsReassign ? reassignId : undefined,
        );
        const movedParts: string[] = [];
        if (res.reassignedTeams) movedParts.push(pluralize(res.reassignedTeams, 'team'));
        if (res.reassignedUsers) {
          movedParts.push(pluralize(res.reassignedUsers, 'person', 'people'));
        }
        pushToast({
          variant: 'success',
          title: `Deleted business unit "${target.bu.name}"`,
          description:
            movedParts.length > 0
              ? `Moved ${movedParts.join(' and ')} to the selected business unit.`
              : 'Its monthly cap was removed and past spend records were kept.',
        });
      } else if (target.kind === 'team') {
        const res = await deleteTeam(target.team.teamId, reassignId || undefined);
        const movedParts: string[] = [];
        if (res.reassignedUsers) {
          movedParts.push(pluralize(res.reassignedUsers, 'person', 'people'));
        }
        if (res.reassignedMappings) {
          movedParts.push(pluralize(res.reassignedMappings, 'sign-in rule'));
        }
        pushToast({
          variant: 'success',
          title: `Deleted team "${target.team.name}"`,
          description:
            movedParts.length > 0
              ? `Moved ${movedParts.join(' and ')} to the selected team.`
              : 'Its monthly cap was removed and past spend records were kept.',
        });
      } else {
        const res = await deleteUser(target.user.userId);
        const revokedParts: string[] = [];
        if (res.keysRevoked) revokedParts.push(pluralize(res.keysRevoked, 'key'));
        if (res.devicesRevoked) revokedParts.push(pluralize(res.devicesRevoked, 'device'));
        pushToast({
          variant: 'success',
          title: `Deleted ${target.user.displayName} permanently`,
          description:
            revokedParts.length > 0
              ? `Revoked ${revokedParts.join(' and ')}. Historical spend and audit records were kept.`
              : 'Account deleted. Historical spend and audit records were kept.',
        });
      }
      onDeleted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not complete deletion. Try again.');
    } finally {
      setDeleting(false);
    }
  }

  const title =
    target.kind === 'bu'
      ? `Delete "${target.bu.name}"?`
      : target.kind === 'team'
        ? `Delete "${target.team.name}"?`
        : `Delete ${target.user.displayName} permanently?`;

  const confirmLabel =
    target.kind === 'bu'
      ? 'Delete business unit'
      : target.kind === 'team'
        ? 'Delete team'
        : 'Delete permanently';

  return (
    <Dialog
      title={title}
      icon={Trash2}
      tone="bad"
      busy={deleting}
      onClose={onClose}
      testId="scope-delete-modal"
      footer={
        <>
          <button
            type="button"
            data-testid="scope-delete-cancel-btn"
            onClick={onClose}
            disabled={deleting}
            className="ledger-btn-secondary"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="scope-delete-confirm-btn"
            disabled={deleting || missingRequiredTarget}
            onClick={() => void handleConfirm()}
            className="ledger-btn-danger"
          >
            {deleting ? 'Deleting…' : confirmLabel}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        {error ? (
          <div
            role="alert"
            data-testid="scope-delete-error"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2.5 text-small text-status-blocked"
          >
            {error}
          </div>
        ) : null}

        {target.kind === 'bu' ? (
          <>
            <p className="text-body text-mid">
              This business unit currently has{' '}
              <strong className="font-semibold text-ink">
                {pluralize(target.bu.teamCount, 'team')}
              </strong>{' '}
              and{' '}
              <strong className="font-semibold text-ink">
                {pluralize(target.bu.userCount, 'person', 'people')}
              </strong>
              .
            </p>

            {unitNeedsReassign ? (
              <div>
                <label htmlFor="scope-delete-reassign-bu" className="ledger-label">
                  Move teams and people to
                </label>
                {target.alternateBus.length > 0 ? (
                  <select
                    id="scope-delete-reassign-bu"
                    data-testid="scope-delete-reassign-select"
                    value={reassignId}
                    onChange={(e) => setReassignId(e.target.value)}
                    required
                    disabled={deleting}
                    className="ledger-input"
                  >
                    {target.alternateBus.map((alt) => (
                      <option key={alt.buId} value={alt.buId}>
                        {alt.name} ({pluralize(alt.teamCount, 'team')} ·{' '}
                        {pluralize(alt.userCount, 'person', 'people')})
                      </option>
                    ))}
                  </select>
                ) : (
                  <p className="text-small text-status-alert">
                    No other active business unit is available. Add another business unit before
                    deleting this one.
                  </p>
                )}
              </div>
            ) : null}

            <div className="space-y-1.5 border-t border-line pt-3 text-small text-mid">
              <p>Deleting this business unit will:</p>
              <ul className="list-disc space-y-1 pl-5">
                <li>Remove its monthly budget cap immediately.</li>
                {unitNeedsReassign ? (
                  <li>
                    Move its {pluralize(target.bu.teamCount, 'team')} and{' '}
                    {pluralize(target.bu.userCount, 'person', 'people')} to the selected business
                    unit above.
                  </li>
                ) : null}
                <li>Retain historical spend records and audit log entries.</li>
              </ul>
            </div>
          </>
        ) : target.kind === 'team' ? (
          <>
            <p className="text-body text-mid">
              This team currently has{' '}
              <strong className="font-semibold text-ink">
                {pluralize(target.team.userCount, 'person', 'people')}
              </strong>
              .
            </p>

            <div>
              <label htmlFor="scope-delete-reassign-team" className="ledger-label">
                Move people and sign-in rules to
                {!teamRequiresReassign ? (
                  <span className="ml-1 font-normal text-muted">(optional)</span>
                ) : null}
              </label>
              {target.alternateTeams.length > 0 ? (
                <select
                  id="scope-delete-reassign-team"
                  data-testid="scope-delete-reassign-select"
                  value={reassignId}
                  onChange={(e) => setReassignId(e.target.value)}
                  required={teamRequiresReassign}
                  disabled={deleting}
                  className="ledger-input"
                >
                  {!teamRequiresReassign ? (
                    <option value="">None — delete without moving</option>
                  ) : null}
                  {target.alternateTeams.map((alt) => (
                    <option key={alt.teamId} value={alt.teamId}>
                      {alt.name} ({alt.buName})
                    </option>
                  ))}
                </select>
              ) : teamRequiresReassign ? (
                <p className="text-small text-status-alert">
                  No other active team is available to receive members. Add another team before
                  deleting this one.
                </p>
              ) : (
                <p className="ledger-hint">No other teams are available.</p>
              )}
            </div>

            <div className="space-y-1.5 border-t border-line pt-3 text-small text-mid">
              <p>Deleting this team will:</p>
              <ul className="list-disc space-y-1 pl-5">
                <li>Remove its monthly budget cap immediately.</li>
                {reassignId ? (
                  <li>
                    Move its {pluralize(target.team.userCount, 'person', 'people')} and any sign-in
                    group rules to the selected team above.
                  </li>
                ) : null}
                <li>Retain historical spend records and audit log entries.</li>
              </ul>
            </div>
          </>
        ) : (
          <>
            <p className="text-body text-mid">
              {target.user.displayName} ({target.user.email}) · {formatRoleLabel(target.user.role)}
            </p>

            <div className="space-y-1.5 border-t border-line pt-3 text-small text-mid">
              <p className="font-medium text-status-blocked">
                This cannot be undone.
              </p>
              <ul className="list-disc space-y-1 pl-5">
                <li>
                  Active keys and connected devices stop working immediately and the account is
                  deleted.
                </li>
                <li>
                  If you may need to restore access later, suspend or offboard the account instead.
                </li>
                <li>Historical spend records and audit log entries are retained.</li>
              </ul>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
