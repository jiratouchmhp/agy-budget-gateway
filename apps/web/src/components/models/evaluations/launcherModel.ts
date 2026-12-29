/** What the launcher needs to pick, size and price a run before it starts. */
import {
  EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
  EVAL_EFFORTS,
  EVAL_EFFORT_LABELS,
  EVAL_MAX_SETTINGS,
  RANKING_MIN_SHARED_TASKS,
  cleanBaseModelDisplayName,
  compareModelsNewestFirst,
  isModelConnectionComplete,
  isModelSelectableForRouting,
  isStopTask,
  isTestedCase,
  resolveModelEffortLevels,
  settingKey,
  smallestProvableGap,
  type CreateEvalCaseInput,
  type EvalCostHistoryRow,
  type EvalEffort,
  type EvalRun,
  type EvalSetting,
  type EvalSuite,
  type ModelCatalogEntry,
  type ValidateEvalTaskResult,
} from '@agy/shared';
import { pluralize } from '../../../utils/format';
import { egressOf } from '../catalog/modelText';
import { usd, usdShort } from './evalModel';

/** The server turns down a smaller cap, because every attempt in progress holds back its own limit. */
export const MIN_RUN_BUDGET_USD = EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD * 2;
/** The server saves no larger set. */
export const MAX_TASKS = 50;

// Models and effort levels --------------------------------------------------

/** Effort levels to offer. A model without any is tested as it is. */
export function effortChoices(model: ModelCatalogEntry): EvalEffort[] {
  const levels = resolveModelEffortLevels(model);
  return levels.length > 0 ? levels : ['default'];
}

/**
 * Models a run may use, newest first. `accepted` is the server's own list. It refuses every other model,
 * and it includes pilot models, which are often the ones to test.
 */
export function testableModels(
  catalog: readonly ModelCatalogEntry[],
  accepted: readonly ModelCatalogEntry[] = [],
): ModelCatalogEntry[] {
  const ids = new Set(accepted.map((m) => m.modelId));
  const known = catalog.length > 0 ? catalog : accepted;
  const ready = known.filter((m) =>
    ids.size > 0 ? ids.has(m.modelId) && isModelConnectionComplete(m) : isModelSelectableForRouting(m),
  );
  return [...(ready.length > 0 ? ready : known.filter((m) => m.enabled))].sort(compareModelsNewestFirst);
}

/** One row of the grid. */
export interface GridModel {
  modelId: string;
  name: string;
  provider: string;
  /** Runs outside Google Cloud. */
  outside: boolean;
  levels: EvalEffort[];
}

export const toGridModels = (models: readonly ModelCatalogEntry[]): GridModel[] =>
  models.map((m) => ({
    modelId: m.modelId,
    name: cleanBaseModelDisplayName(m.displayName, m.modelId),
    provider: m.provider,
    outside: egressOf(m) === 'external_egress',
    levels: effortChoices(m),
  }));

/** Selected models first, then models with a past price, then the rest, keeping input order inside each group. */
export function orderGridModels(
  models: readonly GridModel[],
  selectedIds: ReadonlySet<string>,
  prices: ReadonlyMap<string, number>,
): GridModel[] {
  const rank = (m: GridModel) =>
    selectedIds.has(m.modelId)
      ? 0
      : m.levels.some((effort) => prices.has(settingKey({ modelId: m.modelId, effort })))
        ? 1
        : 2;
  return [...models].sort((a, b) => rank(a) - rank(b));
}

/** The columns of the grid: every level that some model has. */
export const gridLevels = (models: readonly GridModel[]): EvalEffort[] =>
  EVAL_EFFORTS.filter((level) => level !== 'default' && models.some((m) => m.levels.includes(level)));

/** "Medium", or "Standard" for a model without effort levels. */
export const levelText = (level: EvalEffort): string => (level === 'default' ? 'Standard' : EVAL_EFFORT_LABELS[level]);

/** "Gemini 4 Neon High" */
export function settingName(models: readonly GridModel[], { modelId, effort }: EvalSetting): string {
  const name = models.find((m) => m.modelId === modelId)?.name ?? modelId;
  return effort === 'default' ? name : `${name} ${EVAL_EFFORT_LABELS[effort]}`;
}

// Picking -------------------------------------------------------------------

/** Keys (`settingKey`) of the chosen cells. */
export type Picks = ReadonlySet<string>;

export const NO_PICKS: Picks = new Set();

export const samePicks = (a: Picks, b: Picks): boolean => a.size === b.size && [...a].every((key) => b.has(key));

/** In the order of the grid, which is also the order of the run. */
export const settingsOf = (models: readonly GridModel[], picks: Picks): EvalSetting[] =>
  models.flatMap(({ modelId, levels }) =>
    levels.map((effort) => ({ modelId, effort })).filter((s) => picks.has(settingKey(s))),
  );

export function togglePick(picks: Picks, key: string): Picks {
  const next = new Set(picks);
  if (!next.delete(key)) next.add(key);
  return next;
}

const keysAt = (models: readonly GridModel[], level: EvalEffort): string[] =>
  models.filter((m) => m.levels.includes(level)).map((m) => settingKey({ modelId: m.modelId, effort: level }));

/** Whether a level is picked for all, some or none of the models that have it. */
export function levelState(models: readonly GridModel[], picks: Picks, level: EvalEffort): boolean | 'mixed' {
  const keys = keysAt(models, level);
  const on = keys.filter((key) => picks.has(key)).length;
  return on === 0 ? false : on === keys.length ? true : 'mixed';
}

/** A column title picks its level for every model, or clears it when every model has it already. */
export function toggleLevel(models: readonly GridModel[], picks: Picks, level: EvalEffort): Picks {
  const keys = keysAt(models, level);
  const clear = keys.every((key) => picks.has(key));
  const next = new Set(picks);
  for (const key of keys) {
    if (clear) next.delete(key);
    else next.add(key);
  }
  return next;
}

/** Every model at Medium. A model without effort levels joins as it is. */
export const allAtMedium = (models: readonly GridModel[]): Picks =>
  new Set([...keysAt(models, 'medium'), ...keysAt(models, 'default')]);

/**
 * The given settings as cells, and how many of them are not offered any more. Runs from before effort levels
 * have none, so their models start at Medium.
 */
export function offeredPicks(
  models: readonly GridModel[],
  settings: readonly EvalSetting[],
): { picks: Picks; missing: number } {
  const picks = new Set<string>();
  let missing = 0;
  for (const { modelId, effort } of settings) {
    const levels = models.find((m) => m.modelId === modelId)?.levels ?? [];
    const plain = levels[0] === 'default' || effort === 'default';
    const level = levels.find((l) => l === effort) ?? (plain ? (levels.find((l) => l === 'medium') ?? levels[0]) : undefined);
    if (level) picks.add(settingKey({ modelId, effort: level }));
    else missing += 1;
  }
  return { picks, missing };
}

/** What the newest run compared. */
export function lastRunSettings(runs: readonly EvalRun[]): EvalSetting[] {
  const [newest] = [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!newest) return [];
  return newest.settings?.length > 0
    ? newest.settings
    : newest.targetModels.map((modelId) => ({ modelId, effort: 'default' as const }));
}

// Tasks ---------------------------------------------------------------------

/** A task while it is being chosen or edited. */
export interface TaskDraft extends CreateEvalCaseInput {
  localId: string;
  selected: boolean;
  /** Somebody changed it here, so it is no longer the ready-made or saved task. */
  edited?: boolean;
  validation?: ValidateEvalTaskResult | null;
}

let made = 0;
export function toDraft(task: CreateEvalCaseInput, prefix = 'task'): TaskDraft {
  made += 1;
  return { ...task, localId: `${prefix}-${made}`, selected: true, validation: null };
}

export interface TaskCount {
  /** Tasks that decide which setting is better. */
  coding: number;
  /** Tasks where the right answer is to stop and ask. */
  stop: number;
  /** Past prompts and other tasks without tests. */
  untested: number;
}

export function countTasks(tasks: readonly CreateEvalCaseInput[]): TaskCount {
  const stop = tasks.filter(isStopTask).length;
  const coding = tasks.filter((t) => !isStopTask(t) && isTestedCase(t)).length;
  return { coding, stop, untested: tasks.length - stop - coding };
}

/** What is in the chosen set, in one sentence. */
export function tasksLine(tasks: readonly CreateEvalCaseInput[], set: 'full' | 'quick' | 'own'): string {
  const { coding, stop, untested } = countTasks(tasks);
  if (tasks.length === 0) return 'No task chosen yet.';
  if (set === 'quick') return `${pluralize(tasks.length, 'easy task')}. They show if a model works at all.`;
  const parts = [
    ...(coding > 0 ? [pluralize(coding, 'coding task')] : []),
    ...(stop > 0 ? [`${coding > 0 ? stop : pluralize(stop, 'task')} where the right answer is to stop and ask`] : []),
    ...(untested > 0 ? [`${coding + stop > 0 ? untested : pluralize(untested, 'task')} without tests`] : []),
  ];
  return `${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]}.`;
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

export function sameTasks(saved: readonly CreateEvalCaseInput[], tasks: readonly CreateEvalCaseInput[]): boolean {
  if (saved.length === 0 || saved.length !== tasks.length) return false;
  const ordered = [...saved].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  return ordered.every((task, i) => taskText(task) === taskText(tasks[i]));
}

/**
 * A saved set with this name and exactly these tasks, so running them again does not save another copy. The
 * overview lists older sets without their tasks, so only sets saved since the page was opened can match. That is
 * on purpose: an older copy keeps the hidden tests of its time, and the browser cannot see that they changed.
 */
export function findSameSuite(
  suites: readonly EvalSuite[],
  name: string,
  tasks: readonly CreateEvalCaseInput[],
): EvalSuite | null {
  return (
    suites.find((s) => s.sourceMode === 'scratch' && s.name === name && sameTasks(s.cases ?? [], tasks)) ?? null
  );
}

/**
 * What the server gets. The browser never has the hidden tests, so it names the task they belong to and the
 * server copies them.
 */
export function toCaseInput(draft: TaskDraft, sortOrder: number): CreateEvalCaseInput {
  const { localId: _id, selected: _selected, edited: _edited, validation: _validation, caseId, hiddenTests, ...task } = draft;
  const own = hiddenTests && hiddenTests.length > 0;
  return {
    ...task,
    ...(own ? { hiddenTests } : {}),
    ...(!own && (task.hiddenTestCount ?? 0) > 0 && caseId ? { caseId } : {}),
    sortOrder,
  };
}

// Price ---------------------------------------------------------------------

/** A price from fewer attempts than this is mostly luck. */
export const MIN_PRICED_ATTEMPTS = 3;

/** Average cost of one task by setting key, from past runs. */
export const pastPrices = (history: readonly EvalCostHistoryRow[]): ReadonlyMap<string, number> =>
  new Map(
    history
      .filter((h) => h.attempts >= MIN_PRICED_ATTEMPTS && h.avgCostUsd > 0)
      .map((h) => [settingKey(h), h.avgCostUsd]),
  );

export interface RunEstimate {
  /** Cost of the settings with a past price only, so it is a lower limit while `unpriced` is above 0. */
  usd: number;
  priced: number;
  unpriced: number;
}

export function estimateRun(
  settings: readonly EvalSetting[],
  tasks: number,
  tries: number,
  prices: ReadonlyMap<string, number>,
): RunEstimate {
  const known = settings.flatMap((s) => prices.get(settingKey(s)) ?? []);
  return {
    usd: known.reduce((sum, price) => sum + price, 0) * tasks * tries,
    priced: known.length,
    unpriced: settings.length - known.length,
  };
}

const round = (v: number) => (v >= 10 ? Math.round(v) : v >= 1 ? Math.round(v * 10) / 10 : Math.round(v * 100) / 100);

/** An estimate without false precision: "$22", "$4.60", "$0.45". */
export const roughUsd = (v: number): string => (v > 0 && v < 0.01 ? usd(v) : usdShort(Number(round(v).toFixed(2))));

/** The likely cost, and how far it is above the limit. Rounded so that the two add up on the screen. */
export function costAgainstLimit(costUsd: number, limitUsd: number): { cost: string; over: string | null } {
  if (!Number.isFinite(limitUsd) || Number(costUsd.toFixed(2)) <= Number(limitUsd.toFixed(2))) {
    return { cost: roughUsd(costUsd), over: null };
  }
  const shown = round(costUsd) > limitUsd ? round(costUsd) : costUsd;
  const diff = Number((shown - limitUsd).toFixed(2));
  return { cost: shown === costUsd ? usd(costUsd) : roughUsd(costUsd), over: diff > 0 ? usdShort(diff) : null };
}

/** One click that brings a run closer to its limit. */
export type Saving =
  | { kind: 'remove'; setting: EvalSetting; savesUsd: number }
  | { kind: 'quick'; costUsd: number; atLeast?: boolean }
  | { kind: 'one_try'; costUsd: number; atLeast?: boolean }
  | { kind: 'raise'; limitUsd: number }
  | { kind: 'tasks' };

/** What to offer when a run would cost more than its limit, the most useful first. */
export function savings({
  settings,
  tasks,
  quickTasks,
  tries,
  prices,
  maxUsd,
  minSettings = 2,
}: {
  settings: readonly EvalSetting[];
  tasks: number;
  /** Tasks in the Quick check, or 0 when it is chosen already or does not exist. */
  quickTasks: number;
  tries: number;
  prices: ReadonlyMap<string, number>;
  /** The highest limit the organization allows. */
  maxUsd: number;
  /** Fewest settings to keep when offering to remove one. */
  minSettings?: number;
}): Saving[] {
  const priceOf = (s: EvalSetting) => prices.get(settingKey(s)) ?? 0;
  const costOf = (n: number, times: number) => estimateRun(settings, n, times, prices).usd;
  const hasUnpriced = settings.some((s) => !prices.has(settingKey(s)));
  const [dearest] = [...settings].sort((a, b) => priceOf(b) - priceOf(a));
  const enough = Math.ceil(costOf(tasks, tries) + EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD);
  const ways: Saving[] = [
    ...(settings.length > minSettings && dearest && priceOf(dearest) > 0
      ? [{ kind: 'remove' as const, setting: dearest, savesUsd: priceOf(dearest) * tasks * tries }]
      : []),
    ...(quickTasks > 0 && quickTasks < tasks
      ? [{ kind: 'quick' as const, costUsd: costOf(quickTasks, tries), atLeast: hasUnpriced }]
      : []),
    ...(tries > 1 ? [{ kind: 'one_try' as const, costUsd: costOf(tasks, 1), atLeast: hasUnpriced }] : []),
    ...(enough <= maxUsd ? [{ kind: 'raise' as const, limitUsd: enough }] : []),
  ];
  return ways.length > 0 ? ways.slice(0, 3) : [{ kind: 'tasks' }];
}

export function savingText(way: Saving, models: readonly GridModel[]): string {
  switch (way.kind) {
    case 'remove':
      return `Remove ${settingName(models, way.setting)}, saves ${roughUsd(way.savesUsd)}`;
    case 'quick':
      return `Use the Quick check, ${way.atLeast ? 'at least' : 'about'} ${roughUsd(way.costUsd)}`;
    case 'one_try':
      return `Use 1 try, ${way.atLeast ? 'at least' : 'about'} ${roughUsd(way.costUsd)}`;
    case 'raise':
      return `Raise the limit to ${usdShort(way.limitUsd)}`;
    case 'tasks':
      return 'Choose fewer tasks';
  }
}

// What the run can say --------------------------------------------------------

/** What a run of this size can prove. */
export function proofLine(tasks: readonly CreateEvalCaseInput[]): string {
  const { coding, untested } = countTasks(tasks);
  if (coding === 0 && untested > 0) {
    const what = tasks.every((t) => t.executionMode === 'single_shot') ? 'Past prompts' : 'These tasks';
    return `${what} have no tests. You can compare cost and time, not quality.`;
  }
  if (coding < RANKING_MIN_SHARED_TASKS) return 'Too few tasks to compare models.';
  const gap = smallestProvableGap(coding);
  return gap === null
    ? `With ${coding} tasks, most gaps could still be luck.`
    : `A gap smaller than about ${Math.round(gap * 100)} points could still be luck.`;
}

/** Said when the limit may end the run before every attempt is done. Null when it cannot, or surely does not. */
export function limitLine(cost: RunEstimate, attempts: number, limitUsd: number): string | null {
  const known = cost.priced + cost.unpriced;
  if (known === 0 || attempts === 0 || Number(cost.usd.toFixed(2)) > Number(limitUsd.toFixed(2))) return null;
  if (cost.unpriced > 0) {
    const what = cost.priced === 0 ? 'No past price yet.' : `${cost.unpriced} of ${known} have no past price.`;
    return attempts * EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD > limitUsd
      ? `${what} The run stops at your limit.`
      : `${what} One attempt can cost up to ${usd(EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD)}.`;
  }
  return cost.usd + EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD > limitUsd
    ? 'This is close to your limit, so the last attempts may not run.'
    : null;
}

/** Why the run cannot start yet, or null. Being over the limit has its own message. */
export function startProblem({
  runnerReady,
  gatewayReady,
  picked,
  quick,
  tasks,
  newSet,
  limitUsd,
  maxUsd,
  reasonMissing,
  confirmMissing,
}: {
  runnerReady: boolean;
  gatewayReady: boolean;
  picked: number;
  /** The Quick check also works for one new model. */
  quick: boolean;
  tasks: number;
  /** The tasks are saved as a new set when the run starts. */
  newSet: boolean;
  limitUsd: number;
  maxUsd: number;
  reasonMissing: boolean;
  confirmMissing: boolean;
}): string | null {
  if (!runnerReady) return 'The test runner is not set up yet.';
  if (!gatewayReady) return 'The Gateway is not connected.';
  if (picked === 0) return quick ? 'Pick a model to check.' : 'Pick at least two to compare.';
  if (picked === 1 && !quick) return 'Pick one more to compare.';
  if (picked > EVAL_MAX_SETTINGS) return `Pick ${EVAL_MAX_SETTINGS} at most. You have ${picked}.`;
  if (tasks === 0) return 'Choose at least one task.';
  if (newSet && tasks > MAX_TASKS) return `A new set can have up to ${MAX_TASKS} tasks.`;
  if (!(limitUsd >= MIN_RUN_BUDGET_USD && limitUsd <= maxUsd)) {
    return `Set a limit from ${usdShort(MIN_RUN_BUDGET_USD)} to ${usdShort(maxUsd)}.`;
  }
  if (reasonMissing) return 'Say why you need these prompts.';
  if (confirmMissing) return 'Confirm first that the prompts may leave Google Cloud.';
  return null;
}
