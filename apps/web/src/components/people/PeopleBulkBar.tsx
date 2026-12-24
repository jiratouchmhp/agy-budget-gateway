import { useState } from 'react';
import type { UserRole } from '@agy/shared';
import { formatRoleLabel, pluralize } from '../../utils/format';
import { ROLE_OPTIONS } from './peopleFilters';

/** What can be done with everyone selected. */
export function PeopleBulkBar({
  count,
  busy,
  isOrgAdmin,
  canBulkApplyCaps,
  canManageUsers,
  units,
  onSetCap,
  onAssign,
  onStatus,
  onClear,
}: {
  count: number;
  busy: boolean;
  isOrgAdmin: boolean;
  canBulkApplyCaps: boolean;
  canManageUsers: boolean;
  /** Units with the teams people can move to. */
  units: ReadonlyArray<{ buId: string; name: string; teams: ReadonlyArray<{ teamId: string; name: string }> }>;
  onSetCap: () => void;
  onAssign: (change: { targetTeamId: string } | { targetRole: UserRole }, done: string) => Promise<void>;
  onStatus: (status: 'suspended' | 'offboarded') => void;
  onClear: () => void;
}) {
  const [bulkMoveTeamId, setBulkMoveTeamId] = useState('');
  const [bulkSetRole, setBulkSetRole] = useState<UserRole | ''>('');
  return (
    <div
      data-testid="people-bulk-bar"
      className="flex flex-wrap items-center justify-between gap-2.5 anim-fade border-t border-accent-border bg-accent-subtle px-4 py-2.5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono-tabular text-small font-semibold text-ink">
          {pluralize(count, 'person', 'people')} selected
        </span>

        {canBulkApplyCaps ? (
          <button
            type="button"
            data-testid="bulk-set-cap-btn"
            disabled={busy}
            onClick={onSetCap}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            Set cap
          </button>
        ) : null}

        {canManageUsers ? (
          <>
            <div className="flex items-center gap-1.5">
              <select
                aria-label="Move selected people to team"
                data-testid="bulk-move-team-select"
                value={bulkMoveTeamId}
                onChange={(e) => setBulkMoveTeamId(e.target.value)}
                disabled={busy}
                className="h-9 sm:h-8 max-w-[200px] rounded-lg border border-line bg-card px-2 text-small text-ink focus:border-plot focus:outline-none"
              >
                <option value="">Move to team…</option>
                {units.map((bu) => (
                  <optgroup key={bu.buId} label={bu.name}>
                    {bu.teams.map((t) => (
                      <option key={t.teamId} value={t.teamId}>
                        {t.name}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <button
                type="button"
                data-testid="bulk-move-team-btn"
                disabled={!bulkMoveTeamId || busy}
                onClick={() =>
                  void onAssign({ targetTeamId: bulkMoveTeamId }, 'Moved people')
                }
                className="ledger-btn-secondary ledger-btn-sm"
              >
                Move
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <select
                aria-label="Change role for selected people"
                data-testid="bulk-set-role-select"
                value={bulkSetRole}
                onChange={(e) => setBulkSetRole(e.target.value as UserRole | '')}
                disabled={busy}
                className="h-9 sm:h-8 rounded-lg border border-line bg-card px-2 text-small text-ink focus:border-plot focus:outline-none"
              >
                <option value="">Change role…</option>
                {ROLE_OPTIONS.filter((r) => r.id !== 'org_admin' || isOrgAdmin).map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                data-testid="bulk-set-role-btn"
                disabled={!bulkSetRole || busy}
                onClick={() =>
                  bulkSetRole
                    ? void onAssign(
                        { targetRole: bulkSetRole },
                        `Changed role to ${formatRoleLabel(bulkSetRole)}`,
                      )
                    : undefined
                }
                className="ledger-btn-secondary ledger-btn-sm"
              >
                Apply role
              </button>
            </div>

            <button
              type="button"
              data-testid="bulk-suspend-btn"
              disabled={busy}
              onClick={() => onStatus('suspended')}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              Suspend
            </button>
            <button
              type="button"
              data-testid="bulk-offboard-btn"
              disabled={busy}
              onClick={() => onStatus('offboarded')}
              className="ledger-btn-danger ledger-btn-sm"
            >
              Mark as left company
            </button>
          </>
        ) : null}
      </div>

      <button
        type="button"
        data-testid="bulk-clear-selection-btn"
        disabled={busy}
        onClick={onClear}
        className="text-small font-medium text-plot hover:underline"
      >
        Clear selection
      </button>
    </div>
  );
}
