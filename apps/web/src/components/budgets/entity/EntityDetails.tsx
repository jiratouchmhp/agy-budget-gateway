import { pluralize } from '../../../utils/format';
import { EntityPerson } from './EntityPerson';
import type { EntityDrawerState, EntityForm } from './useEntityForm';

/** Name, ids, contact and status. */
export function EntityDetails({ form, state }: { form: EntityForm; state: NonNullable<EntityDrawerState> }) {
  const { name, setName, slugId, setSlugId, costCenter, setCostCenter, email, setEmail, entityStatus, setEntityStatus, expiresAtDate, setExpiresAtDate, isEditingSyncedUser } = form;
  return (
    <section className="space-y-4 border-t border-line pt-4">
      <h3 className="text-body font-semibold text-ink">Details</h3>

      <div>
        <label htmlFor="entity-name" className="ledger-label">
          {state.kind === 'org' || state.kind === 'edit-org'
            ? 'Organization name'
            : state.kind === 'user' || state.kind === 'edit-user'
              ? 'Full name'
              : state.kind === 'bu' || state.kind === 'edit-bu'
                ? 'Business unit name'
                : 'Team name'}
        </label>
        <input
          id="entity-name"
          data-testid="entity-name-input"
          type="text"
          required
          minLength={2}
          placeholder={
            state.kind === 'org' || state.kind === 'edit-org'
              ? 'e.g. Acme Engineering'
              : state.kind === 'bu' || state.kind === 'edit-bu'
                ? 'e.g. Core Platform'
                : state.kind === 'team' || state.kind === 'edit-team'
                  ? 'e.g. Payments Core'
                  : 'e.g. Jordan Kim'
          }
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="ledger-input"
        />
        {state.kind === 'edit-org' ? (
          <p className="ledger-hint">MDM kits stop working after a rename, so download them again.</p>
        ) : null}
      </div>

      {state.kind === 'edit-org' ? (
        <div>
          <label htmlFor="entity-org-id" className="ledger-label">
            Organization ID
          </label>
          <input
            id="entity-org-id"
            data-testid="entity-org-id"
            type="text"
            value={state.org.orgId}
            disabled
            readOnly
            className="ledger-input font-code"
          />
          <p className="ledger-hint">Cannot be changed after setup.</p>
        </div>
      ) : null}

      {state.kind === 'org' || state.kind === 'bu' || state.kind === 'team' ? (
        <div>
          <label htmlFor="entity-slug" className="ledger-label">
            Custom ID (optional)
          </label>
          <input
            id="entity-slug"
            type="text"
            placeholder={
              state.kind === 'org'
                ? 'org-acme-eng'
                : state.kind === 'bu'
                  ? 'bu-core-platform'
                  : 'team-payments-core'
            }
            value={slugId}
            onChange={(e) => setSlugId(e.target.value)}
            className="ledger-input font-code"
          />
          <p className="ledger-hint">Generated from the name if you leave this blank.</p>
        </div>
      ) : null}

      {state.kind === 'org' ||
      state.kind === 'edit-org' ||
      state.kind === 'bu' ||
      state.kind === 'edit-bu' ? (
        <div>
          <label htmlFor="entity-cost-center" className="ledger-label">
            Cost center code (optional)
          </label>
          <input
            id="entity-cost-center"
            data-testid="entity-cost-center-input"
            type="text"
            placeholder="CC-4120"
            value={costCenter}
            onChange={(e) => setCostCenter(e.target.value)}
            className="ledger-input font-mono-tabular"
          />
          <p className="ledger-hint">Used on monthly chargeback reports.</p>
        </div>
      ) : null}

      {state.kind !== 'org' && state.kind !== 'edit-org' ? (
        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor="entity-email" className="text-caption font-medium text-mid">
              {state.kind === 'bu' || state.kind === 'edit-bu'
                ? 'Business unit admin email (optional)'
                : state.kind === 'team' || state.kind === 'edit-team'
                  ? 'Team manager email'
                  : 'Work email'}
            </label>
            {isEditingSyncedUser ? (
              <span className="text-caption text-muted">Synced</span>
            ) : null}
          </div>
          <input
            id="entity-email"
            data-testid="entity-email-input"
            type="email"
            required={
              state.kind === 'team' || state.kind === 'edit-team' || state.kind === 'user'
            }
            disabled={state.kind === 'edit-user'}
            placeholder="name@company.example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="ledger-input"
          />
        </div>
      ) : null}

      {state.kind === 'team' || state.kind === 'edit-team' ? (
        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label
              htmlFor="entity-team-expires-at"
              className="text-caption font-medium text-mid"
            >
              Expiration date (optional)
            </label>
            {expiresAtDate ? (
              <button
                type="button"
                onClick={() => setExpiresAtDate('')}
                className="text-caption font-medium text-plot hover:underline"
              >
                Clear date
              </button>
            ) : null}
          </div>
          <input
            id="entity-team-expires-at"
            data-testid="entity-team-expires-at"
            type="date"
            value={expiresAtDate}
            onChange={(e) => setExpiresAtDate(e.target.value)}
            className="ledger-input font-mono-tabular"
          />
          <p className="ledger-hint">
            Leave blank for an ongoing team. Useful for short pilots or contractor groups.
          </p>
        </div>
      ) : null}

      {state.kind === 'edit-bu' || state.kind === 'edit-team' ? (
        <div>
          <label htmlFor="entity-lifecycle-status" className="ledger-label">
            Status
          </label>
          <select
            id="entity-lifecycle-status"
            value={entityStatus}
            onChange={(e) => setEntityStatus(e.target.value as 'active' | 'inactive')}
            className="ledger-input"
          >
            <option value="active">Active</option>
            <option value="inactive">Archived</option>
          </select>
          {entityStatus === 'inactive' ? (
            <p className="mt-1.5 text-small text-status-alert">
              {state.kind === 'edit-bu' && state.bu.userCount > 0
                ? `${pluralize(state.bu.userCount, 'person', 'people')} still belong to this business unit. Move them before archiving.`
                : state.kind === 'edit-team' && state.team.userCount > 0
                  ? `${pluralize(state.team.userCount, 'person', 'people')} still belong to this team. Past spend stays visible when you show archived teams.`
                  : 'Archiving hides this from new assignments while keeping past spend records.'}
            </p>
          ) : null}
        </div>
      ) : null}

      {state.kind === 'user' || state.kind === 'edit-user' ? <EntityPerson form={form} state={state} /> : null}
    </section>
  );
}
