import { useEffect, useRef, useState } from 'react';
import type { BusinessUnitNode, TeamNode, UserNode } from '@agy/shared';
import { AlertTriangle, Loader2, Trash2, X } from 'lucide-react';
import { deleteBusinessUnit, deleteTeam, deleteUser } from '../api/client';
import { formatRoleLabel, pluralize } from '../utils/format';
import { useToast } from './ToastProvider';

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
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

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

  useEffect(() => {
    if (!target) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const focusTimer = window.setTimeout(() => {
      dialogRef.current?.focus({ preventScroll: true });
    }, 20);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deleting) {
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
      previouslyFocused?.focus?.();
    };
  }, [target, deleting]);

  if (!target) return null;

  const buNeedsReassign =
    target.kind === 'bu' && (target.bu.teamCount > 0 || target.bu.userCount > 0);
  const teamRequiresReassign = target.kind === 'team' && target.team.userCount > 0;

  const missingRequiredTarget =
    (buNeedsReassign && !reassignId) || (teamRequiresReassign && !reassignId);

  async function handleConfirm() {
    if (!target || missingRequiredTarget) return;
    setError(null);
    setDeleting(true);

    try {
      if (target.kind === 'bu') {
        const res = await deleteBusinessUnit(
          target.bu.buId,
          buNeedsReassign ? reassignId : undefined,
        );
        const movedParts: string[] = [];
        if (res.reassignedTeams) movedParts.push(pluralize(res.reassignedTeams, 'team'));
        if (res.reassignedUsers) movedParts.push(pluralize(res.reassignedUsers, 'engineer'));
        pushToast({
          variant: 'success',
          title: `Deleted Business Unit "${target.bu.name}"`,
          description:
            movedParts.length > 0
              ? `Reassigned ${movedParts.join(' and ')} and synced Redis policies.`
              : 'Removed BU budget policy and Redis enforcement key.',
        });
      } else if (target.kind === 'team') {
        const res = await deleteTeam(target.team.teamId, reassignId || undefined);
        const movedParts: string[] = [];
        if (res.reassignedUsers) movedParts.push(pluralize(res.reassignedUsers, 'engineer'));
        if (res.reassignedMappings) {
          movedParts.push(pluralize(res.reassignedMappings, 'IdP rule'));
        }
        pushToast({
          variant: 'success',
          title: `Deleted Team "${target.team.name}"`,
          description:
            movedParts.length > 0
              ? `Reassigned ${movedParts.join(' and ')} and synced Redis policies.`
              : 'Removed team budget policy and Redis enforcement key.',
        });
      } else {
        const res = await deleteUser(target.user.userId);
        const revokedParts: string[] = [];
        if (res.keysRevoked) revokedParts.push(pluralize(res.keysRevoked, 'virtual key'));
        if (res.devicesRevoked) revokedParts.push(pluralize(res.devicesRevoked, 'DPoP device'));
        pushToast({
          variant: 'success',
          title: `Permanently deleted ${target.user.displayName}`,
          description:
            revokedParts.length > 0
              ? `Revoked ${revokedParts.join(' and ')}; historical FinOps & audit logs preserved.`
              : 'User record removed; historical FinOps & audit logs preserved.',
        });
      }
      onDeleted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete operation failed');
    } finally {
      setDeleting(false);
    }
  }

  const title =
    target.kind === 'bu'
      ? 'Delete Business Unit'
      : target.kind === 'team'
        ? 'Delete Team'
        : 'Delete Engineer Permanently';

  const confirmLabel =
    target.kind === 'bu'
      ? 'Delete Business Unit'
      : target.kind === 'team'
        ? 'Delete Team'
        : 'Delete Permanently';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="scope-delete-modal-title"
      data-testid="scope-delete-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
    >
      <div
        aria-hidden="true"
        onClick={() => {
          if (!deleting) onClose();
        }}
        className="fixed inset-0 bg-slate-950/35 backdrop-blur-[2px] dark:bg-black/65"
      />

      <div
        ref={dialogRef}
        tabIndex={-1}
        className="preline-card relative z-10 w-full max-w-md overflow-hidden focus:outline-none"
      >
        <header className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div className="flex min-w-0 items-start gap-3">
            <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg border border-status-blocked-border bg-status-blocked-bg text-status-blocked">
              <Trash2 className="size-4" strokeWidth={1.75} />
            </span>
            <div className="min-w-0">
              <h2
                id="scope-delete-modal-title"
                className="text-[15px] font-semibold text-ink"
              >
                {title}
              </h2>
              <p className="mt-0.5 truncate text-xs text-muted">
                {target.kind === 'bu'
                  ? `${target.bu.name} · ${target.bu.buId}`
                  : target.kind === 'team'
                    ? `${target.team.name} · ${target.team.teamId}`
                    : `${target.user.displayName} · ${target.user.email}`}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={deleting}
            onClick={onClose}
            aria-label="Close modal"
            className="grid size-7 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-well hover:text-ink disabled:opacity-45"
          >
            <X className="size-4" strokeWidth={1.75} />
          </button>
        </header>

        <div className="space-y-4 px-5 py-4">
          {error ? (
            <div
              role="alert"
              data-testid="scope-delete-error"
              className="flex items-start gap-2 rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2.5 text-xs text-status-blocked"
            >
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
              <span>{error}</span>
            </div>
          ) : null}

          {target.kind === 'bu' ? (
            <>
              <div className="rounded-lg border border-line bg-paper/70 px-3.5 py-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-ink">{target.bu.name}</span>
                  <span className="font-mono-tabular text-[11px] text-muted">
                    {pluralize(target.bu.teamCount, 'team')} ·{' '}
                    {pluralize(target.bu.userCount, 'member')}
                  </span>
                </div>
              </div>

              {buNeedsReassign ? (
                <div>
                  <label htmlFor="scope-delete-reassign-bu" className="ledger-label">
                    Move teams &amp; members to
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
                          {pluralize(alt.userCount, 'member')})
                        </option>
                      ))}
                    </select>
                  ) : (
                    <p className="rounded-lg border border-status-alert-border bg-status-alert-bg px-3 py-2 text-xs text-status-alert">
                      No other active Business Unit is available to receive teams and members.
                      Create another Business Unit before deleting this one.
                    </p>
                  )}
                </div>
              ) : null}

              <ul className="space-y-1.5 text-xs leading-relaxed text-mid">
                <li className="flex items-start gap-2">
                  <span className="mt-1.5 size-1 shrink-0 rounded-full bg-muted" />
                  <span>
                    Removes this Business Unit&apos;s budget policy and Redis enforcement key while
                    preserving historical FinOps spend and admin audit logs.
                  </span>
                </li>
                {buNeedsReassign ? (
                  <li className="flex items-start gap-2">
                    <span className="mt-1.5 size-1 shrink-0 rounded-full bg-muted" />
                    <span>
                      Reassigns {pluralize(target.bu.teamCount, 'team')} and{' '}
                      {pluralize(target.bu.userCount, 'member')} to the selected Business Unit and
                      re-syncs Redis caps.
                    </span>
                  </li>
                ) : null}
              </ul>
            </>
          ) : target.kind === 'team' ? (
            <>
              <div className="rounded-lg border border-line bg-paper/70 px-3.5 py-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-ink">{target.team.name}</span>
                  <span className="font-mono-tabular text-[11px] text-muted">
                    {pluralize(target.team.userCount, 'member')}
                  </span>
                </div>
              </div>

              <div>
                <label htmlFor="scope-delete-reassign-team" className="ledger-label">
                  Move engineers &amp; IdP rules to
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
                      <option value="">None — delete without reassigning</option>
                    ) : null}
                    {target.alternateTeams.map((alt) => (
                      <option key={alt.teamId} value={alt.teamId}>
                        {alt.name} ({alt.buName})
                      </option>
                    ))}
                  </select>
                ) : teamRequiresReassign ? (
                  <p className="rounded-lg border border-status-alert-border bg-status-alert-bg px-3 py-2 text-xs text-status-alert">
                    No other active Team is available to receive members. Create another team before
                    deleting this one.
                  </p>
                ) : (
                  <p className="ledger-hint">No alternate teams available for IdP rule migration.</p>
                )}
              </div>

              <ul className="space-y-1.5 text-xs leading-relaxed text-mid">
                <li className="flex items-start gap-2">
                  <span className="mt-1.5 size-1 shrink-0 rounded-full bg-muted" />
                  <span>
                    Removes this Team&apos;s budget policy and Redis enforcement key while
                    preserving historical FinOps spend and admin audit logs.
                  </span>
                </li>
                {reassignId ? (
                  <li className="flex items-start gap-2">
                    <span className="mt-1.5 size-1 shrink-0 rounded-full bg-muted" />
                    <span>
                      Reassigns {pluralize(target.team.userCount, 'engineer')} and any IdP group
                      mapping rules to the selected Team.
                    </span>
                  </li>
                ) : null}
              </ul>
            </>
          ) : (
            <>
              <div className="rounded-lg border border-line bg-paper/70 px-3.5 py-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-semibold text-ink">{target.user.displayName}</span>
                  <span className="shrink-0 rounded border border-line bg-card px-1.5 py-0.5 text-[10.5px] font-medium text-mid">
                    {formatRoleLabel(target.user.role)}
                  </span>
                </div>
                <p className="mt-0.5 truncate font-mono-tabular text-[11px] text-muted">
                  {target.user.email}
                </p>
              </div>

              <div className="rounded-lg border border-status-blocked-border bg-status-blocked-bg/50 px-3.5 py-2.5 text-xs leading-relaxed text-mid">
                <p className="font-semibold text-status-blocked">
                  Permanent Delete vs. Offboard
                </p>
                <p className="mt-1">
                  Unlike <strong>Offboard</strong> (which keeps an archived seat that can be
                  reactivated), permanent deletion cannot be undone.
                </p>
              </div>

              <ul className="space-y-1.5 text-xs leading-relaxed text-mid">
                <li className="flex items-start gap-2">
                  <span className="mt-1.5 size-1 shrink-0 rounded-full bg-muted" />
                  <span>
                    Immediately revokes all active virtual keys and enrolled DPoP devices and
                    permanently removes the user record.
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="mt-1.5 size-1 shrink-0 rounded-full bg-muted" />
                  <span>
                    Historical FinOps spend records and admin audit log entries remain preserved.
                  </span>
                </li>
              </ul>
            </>
          )}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-line bg-paper/60 px-5 py-3.5">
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
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-status-blocked px-3.5 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {deleting ? (
              <Loader2 className="size-3.5 animate-spin" strokeWidth={2} />
            ) : (
              <Trash2 className="size-3.5" strokeWidth={1.75} />
            )}
            {deleting ? 'Deleting…' : confirmLabel}
          </button>
        </footer>
      </div>
    </div>
  );
}
