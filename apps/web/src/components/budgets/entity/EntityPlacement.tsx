import type { EntityDrawerState, EntityForm } from './useEntityForm';

/** Where a team or person belongs. */
export function EntityPlacement({ form, state }: { form: EntityForm; state: NonNullable<EntityDrawerState> }) {
  const { orgId, setOrgId, buId, setBuId, teamId, setTeamId, availableUnits, availableTeams, isEditMode, isEditingSyncedUser, organizations } = form;
  return (
    <>
      {(!isEditMode && state.kind !== 'org' && organizations.length > 1) ||
      (state.kind !== 'org' &&
        state.kind !== 'edit-org' &&
        state.kind !== 'bu' &&
        state.kind !== 'edit-bu') ? (
        <section className="space-y-4">
          <h3 className="text-body font-semibold text-ink">Placement</h3>

          {!isEditMode && organizations.length > 1 ? (
            <div>
              <label htmlFor="entity-org" className="ledger-label">
                Organization
              </label>
              <select
                id="entity-org"
                value={orgId}
                onChange={(e) => setOrgId(e.target.value)}
                className="ledger-input"
              >
                {organizations.map((org) => (
                  <option key={org.orgId} value={org.orgId}>
                    {org.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {state.kind === 'team' ||
          state.kind === 'user' ||
          state.kind === 'edit-team' ||
          state.kind === 'edit-user' ? (
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <label htmlFor="entity-bu" className="text-caption font-medium text-mid">
                  Business unit
                </label>
                {isEditingSyncedUser ? (
                  <span className="text-caption text-muted">Synced</span>
                ) : null}
              </div>
              <select
                id="entity-bu"
                data-testid="entity-bu-select"
                value={buId}
                onChange={(e) => setBuId(e.target.value)}
                required
                className="ledger-input"
              >
                {availableUnits.map((unit) => (
                  <option
                    key={unit.buId}
                    value={unit.buId}
                    disabled={!unit.active && unit.buId !== buId}
                  >
                    {unit.name}
                    {!unit.active ? ' (archived)' : ''}
                  </option>
                ))}
              </select>
              {state.kind === 'edit-team' ? (
                <>
                  <p className="ledger-hint">
                    Moving this team moves all of its members into the selected business unit immediately.
                  </p>
                  {buId !== state.team.buId ? (
                    <p className="ledger-hint mt-1">
                      Spend from earlier this month stays with the previous unit.
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}

          {state.kind === 'user' || state.kind === 'edit-user' ? (
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <label htmlFor="entity-team" className="text-caption font-medium text-mid">
                  Primary home team (billing &amp; daily allowance)
                </label>
                {isEditingSyncedUser ? (
                  <span className="text-caption text-muted">Synced</span>
                ) : null}
              </div>
              <select
                id="entity-team"
                data-testid="entity-team-select"
                value={teamId}
                onChange={(e) => setTeamId(e.target.value)}
                required
                className="ledger-input"
              >
                {availableTeams.map((team) => (
                  <option
                    key={team.teamId}
                    value={team.teamId}
                    disabled={!team.active && team.teamId !== teamId}
                  >
                    {team.name}
                    {!team.active ? ' (archived)' : ''}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
