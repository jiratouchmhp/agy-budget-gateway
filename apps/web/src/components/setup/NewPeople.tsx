import { Plus, Trash2 } from 'lucide-react';
import { TeamSelect, TextField } from './parts';
import { RoleSelect } from './RoleSelect';
import type { EditablePilotUserRow, SetupTeam } from './types';
import { MIN_PASSWORD, type PeopleStep } from './usePeopleStep';

export function AddPersonButton({ people }: { people: PeopleStep }) {
  return (
    <button
      type="button"
      id="btn-onboarding-add-user"
      data-testid="btn-onboarding-add-user"
      onClick={people.addRow}
      className="ledger-btn-secondary ledger-btn-sm"
    >
      <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
      Add person
    </button>
  );
}

/** Accounts typed in by hand. They are saved with the button here, or when setup is finished. */
export function NewPeople({
  people,
  teams,
  withPassword,
}: {
  people: PeopleStep;
  teams: readonly SetupTeam[];
  /** Local accounts sign in with a password, others with their company account. */
  withPassword: boolean;
}) {
  const { rows, savingRows } = people;
  if (rows.length === 0) return null;
  return (
    <div className="space-y-3">
      {rows.map((row, i) => (
        <PersonForm key={row.localId} index={i} row={row} people={people} teams={teams} withPassword={withPassword} />
      ))}
      <div className="flex justify-end">
        <button
          type="button"
          id="btn-onboarding-save-users"
          data-testid="btn-onboarding-save-users"
          disabled={savingRows}
          aria-busy={savingRows}
          onClick={() => void people.saveRows()}
          className="ledger-btn-secondary"
        >
          {savingRows ? 'Saving…' : rows.length === 1 ? 'Save person' : `Save ${rows.length} people`}
        </button>
      </div>
    </div>
  );
}

function PersonForm({
  index,
  row,
  people,
  teams,
  withPassword,
}: {
  index: number;
  row: EditablePilotUserRow;
  people: PeopleStep;
  teams: readonly SetupTeam[];
  withPassword: boolean;
}) {
  const change = (patch: Partial<EditablePilotUserRow>) => people.changeRow(row.localId, patch);
  const id = (name: string) => `onboarding-person-${index}-${name}`;
  return (
    <div data-testid={`onboarding-user-row-${index}`} className="anim-pop rounded-xl border border-line px-3.5 pt-2 pb-3.5">
      <div className="mb-1 flex min-h-9 items-center justify-between gap-2">
        <span className="min-w-0 truncate text-small font-semibold text-ink">{row.displayName.trim() || `Person ${index + 1}`}</span>
        <button
          type="button"
          aria-label={`Remove person ${index + 1}`}
          onClick={() => people.removeRow(row.localId)}
          className="-mr-2 grid size-10 shrink-0 place-items-center rounded-lg text-muted transition-colors hover:bg-bad-soft hover:text-bad sm:size-8"
        >
          <Trash2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
      <div className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2 xl:grid-cols-3">
        <TextField
          id={id('email')}
          label="Work email"
          type="email"
          placeholder="engineer@company.example"
          value={row.email}
          onChange={(email) => change({ email })}
        />
        <TextField
          id={id('name')}
          label="Full name"
          placeholder="Jordan Lee"
          value={row.displayName}
          onChange={(displayName) => change({ displayName })}
        />
        <TeamSelect id={id('team')} label="Team" value={row.teamId} onChange={(teamId) => change({ teamId })} teams={teams} />
        <RoleSelect id={id('role')} value={row.role} onChange={(role) => change({ role })} />
        <TextField
          id={id('daily')}
          label="Daily allowance (USD)"
          money
          placeholder="25"
          value={row.dailyUsdLimit}
          onChange={(dailyUsdLimit) => change({ dailyUsdLimit })}
        />
        <details className="sm:col-span-2 xl:col-span-3 rounded-lg border border-line bg-paper/50 px-3 py-2">
          <summary className="cursor-pointer select-none text-caption font-medium text-mid hover:text-ink">
            Optional monthly personal ceiling
          </summary>
          <div className="mt-2.5 max-w-xs">
            <TextField
              id={id('monthly')}
              label="Monthly personal ceiling (USD)"
              money
              value={row.monthlyUsdLimit}
              onChange={(monthlyUsdLimit) => change({ monthlyUsdLimit })}
            />
          </div>
        </details>
        {withPassword ? (
          <TextField
            id={id('password')}
            label={`Temporary password (optional, min ${MIN_PASSWORD} characters)`}
            type="password"
            autoComplete="new-password"
            minLength={MIN_PASSWORD}
            info="Without a password this person cannot sign in yet. You can set one later under People."
            value={row.tempPassword}
            onChange={(tempPassword) => change({ tempPassword })}
            className="sm:col-span-2 xl:col-span-3"
          />
        ) : null}
      </div>
    </div>
  );
}
