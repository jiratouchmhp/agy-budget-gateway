import { Plus, Trash2 } from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatDisplayCurrency } from '../../utils/format';
import { colorFor } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { SearchableSelect } from '../ui/SearchableSelect';
import { Field, MoneyFrame, TextField } from './parts';
import { isExplicitZeroCap, type EditableBuRow, type EditableTeamRow, type PendingNewTeamRow } from './types';
import type { BudgetStep } from './useBudgetStep';

/** Each unit with its teams below it. Names and caps are edited in place. */
export function UnitsAndTeams({ budgets }: { budgets: BudgetStep }) {
  const { units, teams, newTeams } = budgets;
  const known = new Set(units.map((u) => u.buId));
  const loose = teams.filter((t) => !known.has(t.buId));
  if (units.length === 0 && teams.length === 0) {
    return (
      <EmptyArt
        size="sm"
        scene="list"
        title="No business units yet"
        detail="The organization cap still applies. Add business units and teams later under Units & teams."
      />
    );
  }
  return (
    <ul className="space-y-3">
      {units.map((unit) => (
        <li key={unit.buId} className="overflow-hidden rounded-xl border border-line">
          <UnitRow budgets={budgets} unit={unit} />
          <ul className="divide-y divide-line">
            {teams
              .filter((t) => t.buId === unit.buId)
              .map((t) => (
                <TeamRow key={t.teamId} budgets={budgets} team={t} />
              ))}
            {newTeams
              .filter((t) => t.buId === unit.buId)
              .map((t) => (
                <NewTeamRow key={t.localId} team={t} onRemove={() => budgets.removeNewTeam(t.localId)} />
              ))}
          </ul>
        </li>
      ))}
      {loose.length > 0 ? (
        <li className="overflow-hidden rounded-xl border border-line">
          <ul className="divide-y divide-line">
            {loose.map((t) => (
              <TeamRow key={t.teamId} budgets={budgets} team={t} />
            ))}
          </ul>
        </li>
      ) : null}
    </ul>
  );
}

const ROW = 'grid grid-cols-[9px_minmax(0,1fr)_112px] items-center gap-x-2.5 gap-y-1 px-3.5 py-2.5 sm:grid-cols-[9px_minmax(0,1fr)_160px]';

function CapProblem({ error, zero, what }: { error?: string; zero: boolean; what: string }) {
  if (!error && !zero) return null;
  return (
    <p role={error ? 'alert' : undefined} className={cn('col-span-2 col-start-2 text-caption font-medium', error ? 'text-bad' : 'text-warn')}>
      {error ?? `A $0 cap blocks this ${what} immediately.`}
    </p>
  );
}

function UnitRow({ budgets, unit }: { budgets: BudgetStep; unit: EditableBuRow }) {
  const error = budgets.errors[`bu:${unit.buId}`];
  return (
    <div className={cn(ROW, 'border-b border-line bg-head/60')}>
      <span aria-hidden="true" style={{ background: colorFor('unit', unit.buId) }} className="size-[9px] rounded-[3px]" />
      <input
        type="text"
        aria-label={`Name of unit ${unit.name}`}
        value={unit.name}
        onChange={(e) => budgets.changeUnit(unit.buId, { name: e.target.value })}
        className="ledger-input font-semibold"
      />
      <MoneyFrame>
        <input
          type="number"
          min={0}
          step="any"
          aria-label={`Monthly cap for unit ${unit.name}`}
          aria-invalid={error ? true : undefined}
          value={unit.monthlyUsdLimit}
          onChange={(e) => budgets.changeUnit(unit.buId, { monthlyUsdLimit: e.target.value })}
          className={cn('ledger-input pl-6 font-mono-tabular font-semibold', error && 'border-status-blocked')}
        />
      </MoneyFrame>
      <CapProblem error={error} zero={isExplicitZeroCap(unit.monthlyUsdLimit)} what="business unit" />
    </div>
  );
}

function TeamRow({ budgets, team }: { budgets: BudgetStep; team: EditableTeamRow }) {
  const error = budgets.errors[`team:${team.teamId}`];
  return (
    <li className={ROW}>
      <span aria-hidden="true" />
      <input
        type="text"
        aria-label={`Name of team ${team.name}`}
        value={team.name}
        onChange={(e) => budgets.changeTeam(team.teamId, { name: e.target.value })}
        className="ledger-input"
      />
      <MoneyFrame>
        <input
          type="number"
          min={0}
          step="any"
          aria-label={`Monthly cap for team ${team.name}`}
          aria-invalid={error ? true : undefined}
          value={team.monthlyUsdLimit}
          onChange={(e) => budgets.changeTeam(team.teamId, { monthlyUsdLimit: e.target.value })}
          className={cn('ledger-input pl-6 font-mono-tabular', error && 'border-status-blocked')}
        />
      </MoneyFrame>
      <CapProblem error={error} zero={isExplicitZeroCap(team.monthlyUsdLimit)} what="team" />
    </li>
  );
}

function NewTeamRow({ team, onRemove }: { team: PendingNewTeamRow; onRemove: () => void }) {
  return (
    <li data-testid="onboarding-pending-new-team" className="anim-pop flex items-center gap-2.5 bg-accent-subtle px-3.5 py-2">
      <Plus className="size-3.5 shrink-0 text-plot" strokeWidth={2.25} aria-hidden="true" />
      <div className="min-w-0 flex-1 text-small">
        <p className="font-semibold text-ink">{team.name}</p>
        {team.managerEmail ? <p className="text-caption break-all text-mid">{team.managerEmail}</p> : null}
      </div>
      <span className="font-mono-tabular text-small font-semibold text-ink">{formatDisplayCurrency(Number(team.monthlyUsdLimit), { decimals: 0 })}</span>
      <button
        type="button"
        aria-label={`Remove new team ${team.name}`}
        onClick={onRemove}
        className="-mr-2 grid size-10 place-items-center rounded-lg text-muted transition-colors hover:bg-card hover:text-bad sm:size-8"
      >
        <Trash2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
      </button>
    </li>
  );
}

export function NewTeamForm({ budgets, managerPlaceholder }: { budgets: BudgetStep; managerPlaceholder: string }) {
  const { draft, changeDraft, units } = budgets;
  return (
    <div data-testid="onboarding-add-team-form" className="anim-pop mt-3 space-y-4 rounded-xl border border-plot/40 bg-accent-subtle p-3.5">
      <div className="grid grid-cols-1 gap-x-4 gap-y-3.5 sm:grid-cols-2">
        <TextField
          id="onboarding-new-team-name"
          label="Team name"
          placeholder="Core Platform"
          value={draft.name}
          onChange={(name) => changeDraft({ name })}
          autoFocus
        />
        <Field id="onboarding-new-team-bu" label="Business unit">
          <SearchableSelect
            id="onboarding-new-team-bu"
            testId="onboarding-new-team-bu"
            ariaLabel="Business unit"
            value={draft.buId || units[0]?.buId || ''}
            onChange={(next) => changeDraft({ buId: next })}
            options={units.map((u) => ({
              value: u.buId,
              label: u.name,
              searchText: `${u.name} ${u.buId}`,
            }))}
            placeholder="Select a business unit…"
            searchPlaceholder="Search business units…"
            emptyText="No business units yet."
            disabled={units.length === 0}
          />
        </Field>
        <TextField
          id="onboarding-new-team-limit"
          label="Monthly cap (USD)"
          money
          value={draft.cap}
          error={budgets.errors.newTeamLimit}
          onChange={(cap) => {
            changeDraft({ cap });
            budgets.clearError('newTeamLimit');
          }}
        />
        <TextField
          id="onboarding-new-team-manager"
          label="Manager email (optional)"
          type="email"
          placeholder={managerPlaceholder}
          value={draft.managerEmail}
          onChange={(managerEmail) => changeDraft({ managerEmail })}
        />
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={budgets.closeDraft} className="ledger-btn-secondary">
          Cancel
        </button>
        <button
          type="button"
          id="btn-onboarding-queue-team"
          data-testid="btn-onboarding-queue-team"
          onClick={budgets.addDraft}
          className="ledger-btn-secondary"
        >
          Add team
        </button>
      </div>
    </div>
  );
}
