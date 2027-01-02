import type { IdpProvider } from '@agy/shared';
import { Plus, RefreshCw, Trash2, UsersRound } from 'lucide-react';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { SearchableSelect } from '../ui/SearchableSelect';
import { Field, TeamSelect, TextField } from './parts';
import { RoleSelect } from './RoleSelect';
import type { EditableMappingRow, SetupTeam } from './types';
import type { RolesStep } from './useRolesStep';

const GROUP_LIST = 'onboarding-discovered-groups-datalist';

/** Which directory group leads to which team and role. */
export function GroupRules({
  roles,
  teams,
  replacesSaved,
}: {
  roles: RolesStep;
  teams: readonly SetupTeam[];
  /** Setup ran before, so saving takes the place of rules that are in use. */
  replacesSaved: boolean;
}) {
  const { rules, groups, finding } = roles;
  return (
    <Card
      icon={UsersRound}
      title={rules.length === 0 ? 'Group rules' : `${rules.length} group ${rules.length === 1 ? 'rule' : 'rules'}`}
      info="Each rule gives a directory group a team and a role. When someone is in several groups, the rule with the lowest priority number wins."
      action={
        <>
          <button
            type="button"
            id="btn-onboarding-discover-step3"
            data-testid="btn-onboarding-discover-step3"
            disabled={finding}
            onClick={() => void roles.findGroups()}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            <RefreshCw className={`size-3.5 ${finding ? 'animate-spin' : ''}`} strokeWidth={1.75} aria-hidden="true" />
            {finding ? 'Discovering…' : 'Discover groups'}
          </button>
          <button
            type="button"
            id="btn-onboarding-add-mapping"
            data-testid="btn-onboarding-add-mapping"
            onClick={() => roles.addRule()}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
            Add rule
          </button>
        </>
      }
    >
      <datalist id={GROUP_LIST}>
        {groups.map((g) => (
          <option key={g.groupId} value={g.groupId}>
            {g.displayName}
          </option>
        ))}
      </datalist>

      {groups.length > 0 ? (
        <div data-testid="onboarding-discovered-quickpick" className="mb-3 flex flex-wrap gap-2 rounded-xl bg-accent-subtle p-3">
          <SearchableSelect
            ariaLabel="Groups found in your directory"
            testId="onboarding-discovered-group-select"
            value={roles.groupId || groups[0].groupId}
            onChange={(next) => roles.setGroupId(next)}
            options={groups.map((g) => ({
              value: g.groupId,
              label: g.displayName,
              hint: g.groupId,
              searchText: `${g.displayName} ${g.groupId}`,
            }))}
            placeholder="Select a directory group…"
            searchPlaceholder="Search directory groups…"
            emptyText="No matching directory groups."
            className="min-w-0 flex-1 basis-56"
          />
          <button
            type="button"
            id="btn-onboarding-add-discovered-group"
            data-testid="btn-onboarding-add-discovered-group"
            onClick={roles.addChosenGroup}
            className="ledger-btn-secondary"
          >
            Use this group
          </button>
        </div>
      ) : null}

      {rules.length === 0 ? (
        <EmptyArt size="sm" scene="list" title="No group rules yet" detail="Discover groups from your directory, or add a rule manually." />
      ) : (
        <ol className="space-y-3">
          {rules.map((rule, i) => (
            <Rule key={rule.localId} index={i} rule={rule} roles={roles} teams={teams} />
          ))}
        </ol>
      )}
      {rules.length > 0 && replacesSaved ? (
        <p className="mt-3 text-small text-warn">Saving replaces the rules in use. Keep every rule you still need.</p>
      ) : null}
    </Card>
  );
}

function Rule({ index, rule, roles, teams }: { index: number; rule: EditableMappingRow; roles: RolesStep; teams: readonly SetupTeam[] }) {
  const change = (patch: Partial<EditableMappingRow>) => roles.changeRule(rule.localId, patch);
  const id = (name: string) => `onboarding-rule-${index}-${name}`;
  return (
    <li data-testid={`onboarding-mapping-row-${index}`} className="anim-pop rounded-xl border border-line px-3.5 pt-2 pb-3.5">
      <div className="mb-1 flex min-h-9 items-center justify-between gap-2">
        <span className="min-w-0 truncate text-small font-semibold text-ink">{rule.idpGroupName.trim() || `Rule ${index + 1}`}</span>
        <button
          type="button"
          aria-label={`Remove rule ${index + 1}`}
          onClick={() => roles.removeRule(rule.localId)}
          className="-mr-2 grid size-10 shrink-0 place-items-center rounded-lg text-muted transition-colors hover:bg-bad-soft hover:text-bad sm:size-8"
        >
          <Trash2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
      <div className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2 xl:grid-cols-3">
        <TextField
          id={id('group')}
          label="Group ID or email"
          mono
          list={GROUP_LIST}
          placeholder="ai-admins@company.example.com"
          value={rule.idpGroupId}
          onChange={(idpGroupId) => change({ idpGroupId })}
        />
        <TextField
          id={id('name')}
          label="Name"
          placeholder="Platform Engineering"
          value={rule.idpGroupName}
          onChange={(idpGroupName) => change({ idpGroupName })}
        />
        <TeamSelect id={id('team')} label="Team" value={rule.teamId} onChange={(teamId) => change({ teamId })} teams={teams} />
        <RoleSelect id={id('role')} value={rule.assignedRole} onChange={(assignedRole) => change({ assignedRole })} />
        <Field id={id('provider')} label="Identity provider">
          <select
            id={id('provider')}
            value={rule.idpProvider}
            onChange={(e) => change({ idpProvider: e.target.value as IdpProvider })}
            className="ledger-input"
          >
            <option value="gcp_cloud_identity">Google Cloud Identity</option>
            <option value="entra_id">Microsoft Entra ID</option>
            <option value="generic_oidc">Other provider (OIDC)</option>
          </select>
        </Field>
        <TextField
          id={id('priority')}
          label="Priority"
          type="number"
          min={1}
          max={1000}
          mono
          value={rule.priority}
          onChange={(priority) => change({ priority })}
        />
      </div>
    </li>
  );
}
