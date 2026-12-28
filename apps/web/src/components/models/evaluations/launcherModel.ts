/** What the launcher needs to size and price a run before it starts. */
import {
  EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
  RANKING_MIN_ATTEMPTS,
  RANKING_MIN_SHARED_TASKS,
  isTestedCase,
  resolveModelEffortLevels,
  settingKey,
  type CreateEvalCaseInput,
  type EffortLevel,
  type EvalCostHistoryRow,
  type EvalEffort,
  type EvalSetting,
  type EvalSuite,
  type ModelCatalogEntry,
  type ValidateEvalTaskResult,
} from '@agy/shared';

/** The server turns down a smaller cap, because every attempt in progress holds back its own limit. */
export const MIN_RUN_BUDGET_USD = EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD * 2;

const USUAL_EFFORTS: readonly EffortLevel[] = ['low', 'medium', 'high'];

/** Effort levels to offer. A model without any is tested as it is. */
export function effortChoices(model: ModelCatalogEntry): EvalEffort[] {
  const levels = resolveModelEffortLevels(model);
  return levels.length > 0 ? levels : ['default'];
}

/** XHigh and Max start switched off, because they cost the most. */
export function usualEfforts(model: ModelCatalogEntry): EvalEffort[] {
  const levels = effortChoices(model);
  const usual = levels.filter((l) => (USUAL_EFFORTS as readonly string[]).includes(l));
  return usual.length > 0 ? usual : levels;
}

export interface RunSize {
  total: number;
  /** Tested attempts per setting. Only these count toward a winner. */
  perSetting: number;
  /** Large enough for `@agy/shared` to name a winner, if the results differ enough. */
  canRank: boolean;
  /** Smallest number of attempts per task that would be enough, or null when there are too few tasks. */
  attemptsNeeded: number | null;
}

/** `tested` is how many of the tasks have tests. */
export function runSize(tasks: number, settings: number, attempts: number, tested = tasks): RunSize {
  const perSetting = tested * attempts;
  return {
    total: tasks * attempts * settings,
    perSetting,
    canRank: settings >= 2 && tested >= RANKING_MIN_SHARED_TASKS && perSetting >= RANKING_MIN_ATTEMPTS,
    attemptsNeeded: tested >= RANKING_MIN_SHARED_TASKS ? Math.ceil(RANKING_MIN_ATTEMPTS / tested) : null,
  };
}

/** A price from fewer attempts than this is mostly luck. */
export const MIN_PRICED_ATTEMPTS = 3;

export interface RunEstimate {
  /** Cost of the settings with a past price only, so it is a lower limit while `unpriced` is above 0. */
  usd: number;
  priced: number;
  unpriced: number;
}

export function estimateRun(
  settings: readonly EvalSetting[],
  tasks: number,
  attempts: number,
  history: readonly EvalCostHistoryRow[],
): RunEstimate {
  const priceOf = new Map(
    history.filter((h) => h.attempts >= MIN_PRICED_ATTEMPTS && h.avgCostUsd > 0).map((h) => [settingKey(h), h.avgCostUsd]),
  );
  const prices = settings.flatMap((s) => priceOf.get(settingKey(s)) ?? []);
  return {
    usd: prices.reduce((sum, p) => sum + p, 0) * tasks * attempts,
    priced: prices.length,
    unpriced: settings.length - prices.length,
  };
}

/** A task while it is being chosen or edited. */
export interface TaskDraft extends CreateEvalCaseInput {
  localId: string;
  selected: boolean;
  validation?: ValidateEvalTaskResult | null;
}

let made = 0;
export function toDraft(task: CreateEvalCaseInput, prefix = 'task'): TaskDraft {
  made += 1;
  return { ...task, localId: `${prefix}-${made}`, selected: true, validation: null };
}

const taskText = (t: CreateEvalCaseInput) =>
  JSON.stringify([
    t.title,
    t.category ?? '',
    t.language ?? 'typescript',
    t.executionMode ?? 'agent_workspace',
    t.promptText,
    (t.workspaceFiles ?? []).map((f) => [f.path, f.content]),
    t.testCode ?? '',
    t.allowedPackages ?? [],
    t.hiddenTests?.length || t.hiddenTestCount || 0,
  ]);

/** A saved set with this name and exactly these tasks, so running them again does not save another copy. */
export function findSameSuite(
  suites: readonly EvalSuite[],
  name: string,
  tasks: readonly CreateEvalCaseInput[],
): EvalSuite | null {
  const wanted = tasks.map(taskText).join('\n');
  return (
    suites.find(
      (s) =>
        s.sourceMode === 'scratch' &&
        s.name === name &&
        s.cases?.length === tasks.length &&
        [...s.cases].sort((a, b) => a.sortOrder - b.sortOrder).map(taskText).join('\n') === wanted,
    ) ?? null
  );
}

/** Why a set of tasks can or cannot name a winner, when some of them have no tests. */
export function untestedNote(tasks: readonly CreateEvalCaseInput[]): string | null {
  const untested = tasks.filter((t) => !isTestedCase(t));
  if (untested.length === 0) return null;
  const what = untested.every((t) => t.executionMode === 'single_shot') ? 'Past prompts' : 'These tasks';
  if (untested.length === tasks.length) return `${what} have no tests. You can compare cost and time, not quality.`;
  return `${untested.length} of ${tasks.length} tasks have no tests. They show cost and time, and do not count toward a winner.`;
}

/**
 * What the server gets. The browser never has the hidden tests, so it names the task they belong to and the
 * server copies them.
 */
export function toCaseInput(draft: TaskDraft, sortOrder: number): CreateEvalCaseInput {
  const { localId: _id, selected: _selected, validation: _validation, caseId, hiddenTests, ...task } = draft;
  const own = hiddenTests && hiddenTests.length > 0;
  return {
    ...task,
    ...(own ? { hiddenTests } : {}),
    ...(!own && (task.hiddenTestCount ?? 0) > 0 && caseId ? { caseId } : {}),
    sortOrder,
  };
}
