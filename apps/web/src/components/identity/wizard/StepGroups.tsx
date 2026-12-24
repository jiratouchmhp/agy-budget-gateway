import type { UnmappedUserPolicy, UserRole } from '@agy/shared';
import { Check, Plus, RefreshCw, Trash2, TriangleAlert } from 'lucide-react';
import { cn } from '../../../utils/cn';
import { formatRoleLabel, pluralize } from '../../../utils/format';
import { MAPPABLE_ROLES } from '../../access/GroupRuleDrawer';
import { PlannedActionsTable, PlannedChanges } from '../../access/SyncPreviewDrawer';
import { Notice } from '../../access/controls';
import { CheckField, Field, SelectField } from '../../access/fields';
import type { IdpWizard } from './useIdpWizard';

const MAX_GROUPS = 16;
const MAX_ACTIONS = 8;

function GroupRules({ wizard }: { wizard: IdpWizard }) {
  const { rules, foundGroups, allTeamsFlat } = wizard;
  const teams = allTeamsFlat.map((t) => ({ value: t.teamId, label: `${t.name} (${t.buName})` }));
  const roles = MAPPABLE_ROLES.map((r) => ({ value: r, label: formatRoleLabel(r) }));
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-body font-semibold text-secondary-ink">Which group gets which team and role</h3>
        <button type="button" data-testid="wizard-add-mapping-row" onClick={() => wizard.addRule()} className="ledger-btn-secondary ledger-btn-sm">
          <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
          Add rule
        </button>
      </div>

      {foundGroups.length > 0 ? (
        <div data-testid="wizard-discovered-group-chips" className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-small text-mid">{pluralize(foundGroups.length, 'group')} found:</span>
          {foundGroups.slice(0, MAX_GROUPS).map((g) => {
            const used = rules.some((r) => r.groupId.toLowerCase() === g.groupId.toLowerCase());
            const Icon = used ? Check : Plus;
            return (
              <button
                key={g.groupId}
                type="button"
                disabled={used}
                onClick={() => wizard.addRule(g)}
                title={g.groupId}
                className={cn(
                  'inline-flex min-h-10 max-w-60 items-center gap-1 rounded-lg border px-2.5 text-caption font-medium transition-colors sm:min-h-7',
                  used ? 'border-transparent bg-good-soft text-good' : 'border-line bg-card text-ink hover:border-plot hover:text-plot',
                )}
              >
                <Icon className="size-3 shrink-0" strokeWidth={2} aria-hidden="true" />
                <span className="truncate">{g.displayName}</span>
                {typeof g.memberCount === 'number' ? <span className={used ? undefined : 'text-muted'}>{g.memberCount}</span> : null}
              </button>
            );
          })}
          {foundGroups.length > MAX_GROUPS ? <span className="text-caption text-muted">and {foundGroups.length - MAX_GROUPS} more</span> : null}
        </div>
      ) : null}

      {rules.length === 0 ? (
        <p className="rounded-xl border border-dashed border-line-strong px-4 py-5 text-center text-small text-mid">
          No rules yet. Add one, or let people without a rule join a team below.
        </p>
      ) : (
        <ul className="space-y-2.5">
          {rules.map((r) => (
            <li
              key={r.localId}
              data-testid={`wizard-staged-mapping-${r.localId}`}
              className="grid items-end gap-2.5 rounded-xl border border-line bg-paper/60 p-3 sm:grid-cols-[repeat(4,minmax(0,1fr))_auto]"
            >
              <Field
                id={`wizard-map-group-id-${r.localId}`}
                label="Group ID or email"
                look="code"
                disabled={Boolean(r.existingId)}
                placeholder="ai-eng@company.example.com"
                value={r.groupId}
                onChange={(groupId) => wizard.changeRule(r.localId, { groupId })}
              />
              <Field
                id={`wizard-map-group-name-${r.localId}`}
                label="Name to show"
                placeholder="Platform engineering"
                value={r.groupName}
                onChange={(groupName) => wizard.changeRule(r.localId, { groupName })}
              />
              <SelectField
                id={`wizard-map-team-${r.localId}`}
                label="Team"
                value={r.teamId}
                onChange={(teamId) => wizard.changeRule(r.localId, { teamId })}
                options={teams}
              />
              <SelectField
                id={`wizard-map-role-${r.localId}`}
                label="Role"
                value={r.role}
                onChange={(role) => wizard.changeRule(r.localId, { role: role as UserRole })}
                options={roles}
              />
              <button
                type="button"
                aria-label={`Remove the rule for ${r.groupName || r.groupId || 'this group'}`}
                onClick={() => wizard.removeRule(r.localId)}
                className="grid size-10 place-items-center justify-self-end rounded-lg text-muted transition-colors hover:bg-bad-soft hover:text-bad sm:size-9"
              >
                <Trash2 className="size-4" strokeWidth={1.75} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function StepGroups({ wizard }: { wizard: IdpWizard }) {
  const { form, set, preview, status, passwordsOff } = wizard;
  const actions = preview?.plannedActions ?? [];
  const mayTurnOff = Boolean(status?.adminSsoVerified) || passwordsOff;
  return (
    <div className="space-y-7">
      {wizard.testPassed ? null : (
        <Notice
          tone="warn"
          icon={TriangleAlert}
          action={
            <button type="button" onClick={() => wizard.jumpTo(3)} className="ledger-btn-secondary ledger-btn-sm">
              Go to the test
            </button>
          }
        >
          Run the test again before you save.
        </Notice>
      )}

      {wizard.local ? null : <GroupRules wizard={wizard} />}

      <section className="space-y-4">
        <h3 className="text-body font-semibold text-secondary-ink">People and sync</h3>
        <div className="grid gap-4 sm:grid-cols-3">
          <SelectField
            id="wizard-unmapped-policy"
            testId="wizard-unmapped-policy"
            label="People without a rule"
            value={form.unmappedUserPolicy}
            onChange={(next) => set({ unmappedUserPolicy: next as UnmappedUserPolicy })}
            options={[
              { value: 'deny', label: 'Cannot sign in' },
              { value: 'jit_default_team', label: 'Join the team on the right' },
            ]}
          />
          <SelectField
            id="wizard-default-team"
            testId="wizard-default-team"
            label="Team for new people"
            value={form.defaultTeamId}
            onChange={(defaultTeamId) => set({ defaultTeamId })}
            options={[
              { value: '', label: 'The first active team' },
              ...wizard.allTeamsFlat.map((t) => ({ value: t.teamId, label: `${t.name} (${t.buName})` })),
            ]}
          />
          <Field
            id="wizard-sync-interval"
            testId="wizard-sync-interval"
            label="Minutes between syncs"
            type="number"
            look="figures"
            min={5}
            max={1440}
            value={form.syncInterval}
            onChange={(syncInterval) => set({ syncInterval })}
          />
        </div>
        <div className="space-y-3">
          <CheckField id="wizard-auto-offboard" testId="wizard-auto-offboard" checked={form.autoOffboard} onChange={(autoOffboard) => set({ autoOffboard })}>
            Offboard people when they leave their groups
          </CheckField>
          {!wizard.local && form.isPrimary ? (
            <CheckField
              id="wizard-retire-bootstrap"
              testId="wizard-retire-bootstrap"
              disabled={!mayTurnOff}
              checked={passwordsOff}
              onChange={wizard.setPasswordsOff}
              hint={mayTurnOff ? undefined : 'An organization admin has to use single sign-on once first.'}
            >
              Turn passwords off
            </CheckField>
          ) : null}
        </div>
      </section>

      {wizard.local ? null : (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-body font-semibold text-secondary-ink">What would change</h3>
            <button
              type="button"
              data-testid="wizard-preview-sync-diff-btn"
              disabled={wizard.previewing}
              onClick={() => void wizard.runPreview()}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <RefreshCw className={cn('size-3.5', wizard.previewing && 'animate-spin')} strokeWidth={1.75} aria-hidden="true" />
              {wizard.previewing ? 'Checking…' : 'Preview'}
            </button>
          </div>
          {wizard.previewError ? (
            <Notice tone="bad" role="alert">
              {wizard.previewError}
            </Notice>
          ) : null}
          {preview ? (
            <div data-testid="wizard-sync-preview-result" className="space-y-4">
              <PlannedChanges result={preview} withUnlinks />
              {actions.length === 0 ? <p className="text-small text-mid">Nobody would change.</p> : null}
              {preview.warning ? (
                <Notice tone="warn" icon={TriangleAlert}>
                  {preview.warning}
                </Notice>
              ) : null}
              {actions.length > 0 ? <PlannedActionsTable actions={actions.slice(0, MAX_ACTIONS)} teamName={wizard.teamName} withReason /> : null}
              {actions.length > MAX_ACTIONS ? <p className="text-small text-muted">and {actions.length - MAX_ACTIONS} more</p> : null}
            </div>
          ) : (
            <p className="text-small text-mid">See who would be added, moved or removed. Nothing is saved yet.</p>
          )}
        </section>
      )}
    </div>
  );
}
