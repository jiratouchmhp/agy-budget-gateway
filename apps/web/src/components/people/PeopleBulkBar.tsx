import { useMemo, useState } from 'react';
import type { UserRole } from '@agy/shared';
import { formatRoleLabel, pluralize } from '../../utils/format';
import { SearchableSelect } from '../ui/SearchableSelect';
import { ROLE_OPTIONS } from './peopleFilters';

const BU_ADMIN_ALLOWED_ROLES: ReadonlySet<UserRole> = new Set([
  'bu_admin',
  'team_manager',
  'developer',
]);

/** Bulk directory & lifecycle actions for selected people (team moves, roles, restore, suspend, offboard). */
export function PeopleBulkBar({
  count,
  inactiveCount,
  busy,
  isOrgAdmin,
  canBulkApplyCaps: _canBulkApplyCaps,
  canManageUsers,
  units,
  onSetCap: _onSetCap,
  onAssign,
  onStatus,
  onRestore,
  onClear,
}: {
  count: number;
  /** Number of selected people currently suspended or offboarded (eligible to restore). */
  inactiveCount?: number;
  busy: boolean;
  isOrgAdmin: boolean;
  /** @deprecated Budget cap bulk editing now lives in Budgets → User caps. */
  canBulkApplyCaps?: boolean;
  canManageUsers: boolean;
  /** Units with the teams people can move to. */
  units: ReadonlyArray<{ buId: string; name: string; teams: ReadonlyArray<{ teamId: string; name: string }> }>;
  /** @deprecated Budget cap bulk editing now lives in Budgets → User caps. */
  onSetCap?: () => void;
  onAssign: (change: { targetTeamId: string } | { targetRole: UserRole }, done: string) => Promise<void>;
  onStatus: (status: 'suspended' | 'offboarded') => void;
  onRestore?: () => void;
  onClear: () => void;
}) {
  const [bulkMoveTeamId, setBulkMoveTeamId] = useState('');
  const [bulkSetRole, setBulkSetRole] = useState<UserRole | ''>('');
  const teamOptions = useMemo(
    () =>
      units.flatMap((bu) =>
        bu.teams.map((t) => ({
          value: t.teamId,
          label: t.name,
          hint: bu.name,
          searchText: `${t.name} ${bu.name} ${t.teamId} ${bu.buId}`,
        })),
      ),
    [units],
  );
  const restoreDisabled = busy || (inactiveCount !== undefined && inactiveCount === 0);
  return (
    <div
      data-testid="people-bulk-bar"
      className="flex flex-wrap items-center justify-between gap-2.5 anim-fade border-t border-accent-border bg-accent-subtle px-4 py-2.5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono-tabular text-small font-semibold text-ink">
          {pluralize(count, 'person', 'people')} selected
        </span>

        {canManageUsers ? (
          <>
            <div className="flex items-center gap-1.5">
              <SearchableSelect
                ariaLabel="Move selected people to team"
                testId="bulk-move-team-select"
                value={bulkMoveTeamId}
                onChange={setBulkMoveTeamId}
                options={teamOptions}
                placeholder="Move to team…"
                searchPlaceholder="Search teams or units…"
                emptyText="No matching teams."
                disabled={busy || teamOptions.length === 0}
                className="w-48 sm:w-52"
              />
              <button
                type="button"
                data-testid="bulk-move-team-btn"
                disabled={!bulkMoveTeamId || busy}
                onClick={() => void onAssign({ targetTeamId: bulkMoveTeamId }, 'Updated team')}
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
                {ROLE_OPTIONS.filter((r) => isOrgAdmin || BU_ADMIN_ALLOWED_ROLES.has(r.id)).map((r) => (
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

            {onRestore ? (
              <button
                type="button"
                data-testid="bulk-restore-btn"
                disabled={restoreDisabled}
                title={
                  inactiveCount === 0
                    ? 'Select suspended or offboarded people to restore'
                    : 'Restore access for selected suspended or offboarded people'
                }
                onClick={onRestore}
                className="ledger-btn-secondary ledger-btn-sm"
              >
                Restore selected
              </button>
            ) : null}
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
              Offboard selected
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
