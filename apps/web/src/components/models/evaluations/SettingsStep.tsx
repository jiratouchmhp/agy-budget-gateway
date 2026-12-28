import { AlertTriangle, Check, CheckCircle2 } from 'lucide-react';
import {
  EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
  EVAL_MAX_SETTINGS,
  RANKING_MIN_ATTEMPTS,
  RANKING_MIN_SHARED_TASKS,
  type EvalCostHistoryRow,
  type EvalEffort,
  type EvalSetting,
  type ModelCatalogEntry,
} from '@agy/shared';
import { cn } from '../../../utils/cn';
import { pluralize } from '../../../utils/format';
import { VendorMark } from '../../ui/Face';
import { Segmented } from '../../ui/KpiTabs';
import { egressOf } from '../catalog/modelText';
import { effortText, usd, usdShort } from './evalModel';
import { MIN_RUN_BUDGET_USD, effortChoices, estimateRun, runSize, usualEfforts } from './launcherModel';

export type AttemptChoice = '1' | '3' | '5';
export type Efforts = Readonly<Record<string, readonly EvalEffort[]>>;

/** Models, effort levels, attempts and the spend cap, with the size and price of the run they add up to. */
export function SettingsStep({
  models,
  efforts,
  onEfforts,
  settings,
  tasks,
  testedTasks = tasks,
  untestedText = null,
  attempts,
  onAttempts,
  budget,
  onBudget,
  maxBudgetUsd,
  history,
}: {
  models: readonly ModelCatalogEntry[];
  /** Chosen effort levels by model ID. A model that is not in here is not chosen. */
  efforts: Efforts;
  onEfforts: (next: Efforts) => void;
  settings: readonly EvalSetting[];
  tasks: number;
  /** How many of them have tests. The others cannot help name a winner. */
  testedTasks?: number;
  untestedText?: string | null;
  attempts: AttemptChoice;
  onAttempts: (next: AttemptChoice) => void;
  /** As typed. */
  budget: string;
  onBudget: (next: string) => void;
  maxBudgetUsd: number;
  history: readonly EvalCostHistoryRow[];
}) {
  const each = Number(attempts);
  const size = runSize(tasks, settings.length, each, testedTasks);
  const cost = estimateRun(settings, tasks, each, history);
  const cap = Number(budget);
  const capOk = cap >= MIN_RUN_BUDGET_USD && cap <= maxBudgetUsd;
  const needed = Math.ceil(cost.usd + EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD);
  const short = cost.priced > 0 && needed > cap;
  // With an unknown price, only a cap that covers the most every attempt may spend is surely enough.
  const mayStop = !short && cost.unpriced > 0 && size.total * EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD > cap;

  function toggleModel(model: ModelCatalogEntry) {
    const { [model.modelId]: chosen, ...rest } = efforts;
    onEfforts(chosen ? rest : { ...rest, [model.modelId]: usualEfforts(model) });
  }

  function toggleEffort(modelId: string, effort: EvalEffort) {
    const now = efforts[modelId] ?? [];
    const next = now.includes(effort) ? now.filter((e) => e !== effort) : [...now, effort];
    if (next.length === 0) {
      const { [modelId]: _gone, ...rest } = efforts;
      onEfforts(rest);
    } else onEfforts({ ...efforts, [modelId]: next });
  }

  return (
    <div className="space-y-6" data-testid="eval-launcher-step-2">
      <section className="space-y-2.5">
        <div className="flex items-baseline justify-between gap-3">
          <h3 className="text-body font-semibold text-secondary-ink">Models and effort</h3>
          <span
            className={cn('text-small', settings.length > EVAL_MAX_SETTINGS ? 'font-medium text-bad' : 'text-muted')}
            data-testid="eval-setting-count"
          >
            {settings.length > EVAL_MAX_SETTINGS
              ? `${settings.length} settings, the most is ${EVAL_MAX_SETTINGS}`
              : pluralize(settings.length, 'setting')}
          </span>
        </div>
        <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card">
          {models.map((m) => {
            const chosen = efforts[m.modelId];
            const levels = effortChoices(m);
            return (
              <li key={m.modelId} className={cn('px-3.5 py-2.5 transition-colors', chosen && 'bg-accent-subtle/50')}>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={Boolean(chosen)}
                    data-testid={`eval-model-choice-${m.modelId}`}
                    onClick={() => toggleModel(m)}
                    className="flex min-w-0 flex-[1_1_220px] items-center gap-2.5 rounded text-left"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'grid size-[18px] shrink-0 place-items-center rounded-[5px] border',
                        chosen ? 'border-plot-fill bg-plot-fill text-white' : 'border-line-strong bg-card',
                      )}
                    >
                      {chosen ? <Check className="size-3" strokeWidth={3} /> : null}
                    </span>
                    <VendorMark provider={m.provider} size={26} />
                    <span className="min-w-0">
                      <span className="block truncate text-small font-semibold text-ink">{m.displayName}</span>
                      {egressOf(m) === 'external_egress' ? (
                        <span className="block text-caption text-warn">Runs outside Google Cloud</span>
                      ) : null}
                    </span>
                  </button>
                  {levels[0] === 'default' ? (
                    <span className="text-caption text-muted">No effort levels</span>
                  ) : chosen ? (
                    <div role="group" aria-label={`Effort levels for ${m.displayName}`} className="flex flex-wrap gap-1.5">
                      {levels.map((level) => {
                        const on = chosen.includes(level);
                        return (
                          <button
                            key={level}
                            type="button"
                            aria-pressed={on}
                            data-testid={`eval-effort-${m.modelId}-${level}`}
                            onClick={() => toggleEffort(m.modelId, level)}
                            className={cn(
                              'min-h-7 rounded-full border px-2.5 text-caption font-semibold transition-colors max-sm:min-h-9',
                              on
                                ? 'border-plot bg-card text-plot shadow-[inset_0_0_0_1px_var(--plot)]'
                                : 'border-line bg-card text-muted hover:border-line-strong hover:text-ink',
                            )}
                          >
                            {effortText(level)}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
        {models.length === 0 ? <p className="text-small text-muted">Turn on a model in the catalog first.</p> : null}
      </section>

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <section>
          <h3 className="mb-2 text-body font-semibold text-secondary-ink">Attempts per task</h3>
          <Segmented
            label="Attempts per task"
            testId="eval-attempts"
            value={attempts}
            onChange={onAttempts}
            options={(['1', '3', '5'] as const).map((id) => ({ id, label: id, testId: `eval-attempts-${id}` }))}
          />
          <p className="mt-1.5 text-caption text-muted">Models give a different answer each time. More attempts, less luck.</p>
        </section>
        <section>
          <label htmlFor="eval-budget-cap" className="mb-2 block text-body font-semibold text-secondary-ink">
            Spend cap (USD)
          </label>
          <input
            id="eval-budget-cap"
            data-testid="eval-budget-cap-input"
            type="number"
            min={MIN_RUN_BUDGET_USD}
            max={maxBudgetUsd}
            step="1"
            value={budget}
            aria-invalid={!capOk}
            onChange={(e) => onBudget(e.target.value)}
            className="ledger-input max-w-[160px] font-mono-tabular"
          />
          <p className={cn('mt-1.5 text-caption', capOk ? 'text-muted' : 'text-bad')} data-testid="eval-cap-note">
            {capOk
              ? `One attempt may spend up to ${usd(EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD)}. The run stops when less than that is left.`
              : `Use ${usdShort(MIN_RUN_BUDGET_USD)} to ${usdShort(maxBudgetUsd)}.`}
          </p>
        </section>
      </div>

      <section className="rounded-xl border border-line bg-paper p-4" data-testid="eval-run-size">
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
          <div>
            <p className="text-small text-muted">This run</p>
            <p className="font-mono-tabular text-display font-semibold tracking-[-0.025em] text-secondary-ink">
              {pluralize(size.total, 'attempt')}
            </p>
            <p className="text-small text-mid">
              {pluralize(tasks, 'task')} × {pluralize(settings.length, 'setting')} × {pluralize(each, 'attempt')}
            </p>
          </div>
          <div className="text-right" data-testid="eval-cost-estimate">
            <p className="text-small text-muted">{cost.priced === 0 ? 'Costs at most' : 'Likely cost'}</p>
            <p className="font-mono-tabular text-display font-semibold tracking-[-0.025em] text-secondary-ink">
              {cost.priced > 0 ? `${cost.unpriced > 0 ? 'At least' : 'About'} ${usd(cost.usd)}` : capOk ? usdShort(cap) : '—'}
            </p>
            <p className="text-small text-mid">
              {cost.priced === 0
                ? 'No past price for these settings yet'
                : cost.unpriced > 0
                  ? `${cost.unpriced} of ${settings.length} settings have no past price yet`
                  : 'From past runs'}
            </p>
          </div>
        </div>

        <div className="mt-4 space-y-2 border-t border-line pt-3.5 text-small">
          <p className="flex items-start gap-2" data-testid="eval-rank-note" data-can-rank={size.canRank}>
            {size.canRank ? (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-good" aria-hidden="true" />
            ) : (
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden="true" />
            )}
            <span className="text-ink">
              {size.canRank
                ? `Big enough to name a winner, with ${size.perSetting} attempts per setting.`
                : settings.length < 2
                  ? 'Choose at least two settings to compare.'
                  : testedTasks === 0 && untestedText
                    ? untestedText
                  : size.attemptsNeeded === null
                    ? `Too small to name a winner. Use at least ${RANKING_MIN_SHARED_TASKS} ${testedTasks < tasks ? 'tasks with tests' : 'tasks'} and ${RANKING_MIN_ATTEMPTS} attempts per setting.`
                    : `Too small to name a winner. ${size.attemptsNeeded <= 3 ? 'Three' : 'Five'} attempts per task would be enough.`}
            </span>
          </p>
          {untestedText && testedTasks > 0 ? (
            <p className="pl-6 text-mid" data-testid="eval-untested-note">
              {untestedText}
            </p>
          ) : null}
          {mayStop && capOk ? (
            <p className="flex items-start gap-2" data-testid="eval-cap-unknown">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden="true" />
              <span className="text-ink">
                {size.canRank ? 'The cap may stop this run before there is a winner.' : 'The cap may stop this run early.'}
              </span>
            </p>
          ) : null}
          {short && capOk ? (
            <p className="flex items-start gap-2" data-testid="eval-cap-short">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden="true" />
              <span className="text-ink">
                This cap will probably stop the run early.{' '}
                {cost.unpriced > 0 ? (
                  'Raise it or choose fewer settings.'
                ) : needed <= maxBudgetUsd ? (
                  <button
                    type="button"
                    onClick={() => onBudget(String(needed))}
                    className="font-semibold text-plot hover:underline"
                  >
                    Use {usdShort(needed)}
                  </button>
                ) : (
                  `Choose fewer settings, or ask for a cap above ${usdShort(maxBudgetUsd)}.`
                )}
              </span>
            </p>
          ) : null}
        </div>
      </section>
    </div>
  );
}
