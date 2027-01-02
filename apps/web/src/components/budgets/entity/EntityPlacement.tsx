import { SearchableSelect } from '../../ui/SearchableSelect';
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
              <SearchableSelect
                id="entity-org"
                ariaLabel="Organization"
                value={orgId}
                onChange={setOrgId}
                searchPlaceholder="Search organizations..."
                options={organizations.map((org) => ({
                  value: org.orgId,
                  label: org.name,
                  searchText: org.orgId,
                }))}
              />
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
              <SearchableSelect
                id="entity-bu"
                testId="entity-bu-select"
                ariaLabel="Business unit"
                value={buId}
                onChange={setBuId}
                placeholder="Choose a business unit..."
                searchPlaceholder="Search business units..."
                options={availableUnits.map((unit) => ({
                  value: unit.buId,
                  label: `${unit.name}${!unit.active ? ' (archived)' : ''}`,
                  searchText: unit.buId,
                  disabled: !unit.active && unit.buId !== buId,
                }))}
              />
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
              <SearchableSelect
                id="entity-team"
                testId="entity-team-select"
                ariaLabel="Primary home team"
                value={teamId}
                onChange={setTeamId}
                placeholder="Choose a team..."
                searchPlaceholder="Search teams..."
                options={availableTeams.map((team) => ({
                  value: team.teamId,
                  label: `${team.name}${!team.active ? ' (archived)' : ''}`,
                  searchText: team.teamId,
                  disabled: !team.active && team.teamId !== teamId,
                }))}
              />
            </div>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
