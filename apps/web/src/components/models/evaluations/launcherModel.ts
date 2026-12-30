/** What the launcher needs to pick, size and price a run before it starts. */
import {
  EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
  EVAL_EFFORTS,
  EVAL_EFFORT_LABELS,
  EVAL_MAX_SETTINGS,
  RANKING_MIN_SHARED_TASKS,
  cleanBaseModelDisplayName,
  compareModelsNewestFirst,
  computePerAttemptBudgetUsd,
  estimateTaskCostUsd,
  getDefaultModelPricing,
  isModelConnectionComplete,
  isModelSelectableForRouting,
  isStopTask,
  isTestedCase,
  jobTypeFromCategory,
  resolveModelAlias,
  resolveModelEffortLevels,
  settingKey,
  smallestProvableGap,
  type CreateEvalCaseInput,
  type EvalCostHistoryRow,
  type EvalEffort,
  type EvalModelPricing,
  type EvalRun,
  type EvalSetting,
  type EvalSuite,
  type EvalTaskDifficulty,
  type EvalTestRunner,
  type EvalWorkspaceFile,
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
/** Minimum tasks per model a limit must cover when at least that many tasks are chosen. */
export const MIN_AFFORDABLE_TASKS_PER_MODEL = RANKING_MIN_SHARED_TASKS;
/** Per-task file upload and paste limits (matched to EvalWorkspaceFileSchema and runner MAX_FILE_CHARS). */
export const MAX_TASK_FILES = 50;
export const MAX_TASK_FILE_BYTES = 250_000;
export const MAX_TASK_TOTAL_BYTES = 2 * 1024 * 1024;
/** Budget utilization thresholds for pre-flight warnings. */
export const PREFLIGHT_BLOCK_PCT = 90;
export const PREFLIGHT_WARN_PCT = 80;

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

const PREFERRED_STARTER_MODEL_IDS = ['gemini-4-hydrogen', 'gemini-helium'] as const;

const defaultEffortFor = (model: GridModel): EvalEffort =>
  model.levels.includes('medium') ? 'medium' : model.levels[0];

/**
 * Picks up to two cost-effective starter models for a first-time run.
 * Prefers Hydrogen and Helium when available, then the lowest-priced in-perimeter models.
 */
export function starterPicks(
  models: readonly GridModel[],
  catalog: readonly ModelCatalogEntry[] = [],
): Picks {
  if (models.length === 0) return NO_PICKS;
  const byId = new Map(models.map((m) => [m.modelId, m]));
  const picked: GridModel[] = [];
  for (const id of PREFERRED_STARTER_MODEL_IDS) {
    const found = byId.get(id);
    if (found) picked.push(found);
  }
  if (picked.length < 2) {
    const taken = new Set(picked.map((m) => m.modelId));
    const catalogById = buildCatalogPriceMap(catalog);
    const remaining = models
      .map((model, index) => {
        const effort = defaultEffortFor(model);
        const pricing = resolveSettingPricing(model.modelId, catalogById, catalog.length > 0);
        const unit = pricing ? estimateTaskCostUsd(pricing, 'standard', effort) : Number.POSITIVE_INFINITY;
        return { model, index, unit: unit > 0 ? unit : Number.POSITIVE_INFINITY };
      })
      .filter((entry) => !taken.has(entry.model.modelId))
      .sort(
        (a, b) =>
          Number(a.model.outside) - Number(b.model.outside) ||
          (a.unit === b.unit ? 0 : a.unit - b.unit) ||
          a.index - b.index,
      );
    for (const entry of remaining) {
      if (picked.length >= 2) break;
      picked.push(entry.model);
    }
  }
  return new Set(picked.map((model) => settingKey({ modelId: model.modelId, effort: defaultEffortFor(model) })));
}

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
  /** True when `hiddenTests` holds uploaded or pasted test files (sent as `testFiles` so the API wraps plain checks). */
  hasCustomTestFiles?: boolean;
  /** Preserved from lightweight overview responses when workspace file contents were omitted. */
  workspaceFileCount?: number;
  validation?: ValidateEvalTaskResult | null;
}

/** Case payload submitted when saving a suite; may include `testFiles` alias instead of `hiddenTests`. */
export type LaunchCasePayload = CreateEvalCaseInput & {
  testFiles?: EvalWorkspaceFile[];
};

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
    (t.hiddenTests && t.hiddenTests.length > 0
      ? t.hiddenTests.map((f) => [f.path, f.content])
      : t.hiddenTestCount || 0),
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
    suites.find(
      (s) => !s.archivedAt && s.sourceMode === 'scratch' && s.name === name && sameTasks(s.cases ?? [], tasks),
    ) ?? null
  );
}

/** Infers whether custom uploaded test files run under Node or Python. */
export function inferEvalTestRunner(
  files: ReadonlyArray<{ path: string }>,
  language?: string | null,
): EvalTestRunner {
  if (files.some((f) => /\.py$/i.test(f.path))) return 'python';
  if (files.some((f) => /\.[cm]?[jt]sx?$/i.test(f.path))) return 'node';
  const low = (language ?? '').trim().toLowerCase();
  return low === 'python' || low === 'py' ? 'python' : 'node';
}

const utf8Encoder = new TextEncoder();

export const utf8ByteLength = (text: string): number => utf8Encoder.encode(text).byteLength;

/** Formats a byte count in plain units for uploaded/pasted task files. */
export function formatFileBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb >= 100 ? `${Math.round(kb)} KB` : `${Number(kb.toFixed(1))} KB`;
}

/**
 * Normalizes and validates one uploaded or pasted task file against path-safety and size bounds.
 */
export function validateTaskFileEntry(
  rawPath: string,
  content: string,
  existingPaths: ReadonlySet<string>,
  currentCount: number,
  currentTotalBytes: number,
): { ok: true; path: string; bytes: number } | { ok: false; error: string } {
  const normalizedRaw = rawPath.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!normalizedRaw || normalizedRaw.endsWith('/') || normalizedRaw.endsWith('/.')) {
    return { ok: false, error: 'Enter a file path such as src/index.ts.' };
  }
  const segments = normalizedRaw.split('/').filter((seg) => seg !== '.');
  const cleaned = segments.join('/');
  if (!cleaned || cleaned.endsWith('/')) {
    return { ok: false, error: 'Enter a file path such as src/index.ts.' };
  }
  if (/^([/\\]|[A-Za-z]:)/.test(cleaned) || cleaned.includes('\0') || segments.includes('..')) {
    return { ok: false, error: `${cleaned} must stay inside the task folder without .. or a leading slash.` };
  }
  if (segments.includes('.git')) {
    return { ok: false, error: `${cleaned} cannot be inside a .git folder.` };
  }
  if (cleaned.length > 256) {
    return { ok: false, error: `${cleaned} is too long. Keep file paths under 256 characters.` };
  }
  if (existingPaths.has(cleaned)) {
    return { ok: false, error: `A file named ${cleaned} is already in this task.` };
  }
  if (content.includes('\0')) {
    return { ok: false, error: `${cleaned} looks like a binary file. Add plain text or code files only.` };
  }
  if (currentCount + 1 > MAX_TASK_FILES) {
    return { ok: false, error: `A task can have up to ${MAX_TASK_FILES} files.` };
  }
  const bytes = utf8ByteLength(content);
  if (bytes > MAX_TASK_FILE_BYTES || content.length > MAX_TASK_FILE_BYTES) {
    return { ok: false, error: `${cleaned} is larger than the 250,000-byte limit.` };
  }
  if (currentTotalBytes + bytes > MAX_TASK_TOTAL_BYTES) {
    return { ok: false, error: 'All files in one task can total up to 2 MB.' };
  }
  return { ok: true, path: cleaned, bytes };
}

/**
 * What the server gets. The browser never has the hidden tests, so it names the task they belong to and the
 * server copies them. Custom uploaded/pasted test files use the `testFiles` alias so the server infers the
 * runner and wraps plain assertion scripts automatically.
 */
export function toCaseInput(draft: TaskDraft, sortOrder: number): LaunchCasePayload {
  const {
    localId: _id,
    selected: _selected,
    edited: _edited,
    hasCustomTestFiles,
    workspaceFileCount: _workspaceFileCount,
    validation: _validation,
    caseId,
    hiddenTests,
    ...task
  } = draft;
  const own = Boolean(hiddenTests && hiddenTests.length > 0);
  if (own && hasCustomTestFiles && hiddenTests) {
    const { hiddenTestCount: _count, ...withoutCount } = task;
    return {
      ...withoutCount,
      testFiles: hiddenTests.map((f) => ({ path: f.path, content: f.content })),
      testRunner: withoutCount.testRunner ?? inferEvalTestRunner(hiddenTests, withoutCount.language),
      sortOrder,
    };
  }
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

const DIFFICULTY_WEIGHT: Record<EvalTaskDifficulty, number> = {
  quick: 0.55,
  easy: 0.65,
  medium: 1.0,
  standard: 1.0,
  hard: 1.5,
  complex: 2.0,
};

export const TASK_DIFFICULTY_LABELS: Record<EvalTaskDifficulty, string> = {
  quick: 'Quick',
  easy: 'Light',
  medium: 'Standard',
  standard: 'Standard',
  hard: 'Large',
  complex: 'Very large',
};

export type TaskLikeForEstimate = CreateEvalCaseInput & { workspaceFileCount?: number };

export function taskDifficultyWeight(difficulty: EvalTaskDifficulty): number {
  return DIFFICULTY_WEIGHT[difficulty] ?? 1.0;
}

/** Classifies a single task by set, mode, category, and code size (calibrated to the starter kit). */
export function classifyTaskDifficulty(task: TaskLikeForEstimate, isQuick = false): EvalTaskDifficulty {
  if (isQuick || task.taskSet === 'quick') return 'quick';
  if (task.executionMode === 'single_shot' || isStopTask(task)) return 'easy';
  const fileCount = Math.max(task.workspaceFiles?.length ?? 0, task.workspaceFileCount ?? 0);
  const fileChars = (task.workspaceFiles ?? []).reduce((sum, f) => sum + f.content.length, 0);
  const promptChars = (task.promptText ?? '').trim().length;
  if (fileCount === 0 && promptChars < 200) return 'standard';
  const sizeChars = fileChars > 0 ? fileChars + promptChars : fileCount > 0 ? promptChars + fileCount * 1_600 : promptChars;
  if (sizeChars >= 60_000 || fileCount >= 24) return 'complex';
  if (sizeChars >= 36_000 || fileCount >= 18) return 'hard';
  const job = jobTypeFromCategory(task.category);
  if (sizeChars <= 10_500 && fileCount <= 11 && job !== 'refactor' && job !== 'feature' && job !== 'security') {
    return 'easy';
  }
  return 'standard';
}

function hasPositivePricing(pricing: EvalModelPricing | undefined): pricing is EvalModelPricing {
  if (!pricing) return false;
  return (
    pricing.inputUsdPer1m > 0 ||
    pricing.outputUsdPer1m > 0 ||
    (pricing.cachedInputUsdPer1m ?? 0) > 0 ||
    (pricing.thinkingOutputUsdPer1m ?? 0) > 0
  );
}

export function buildCatalogPriceMap(catalog: readonly ModelCatalogEntry[]): Map<string, ModelCatalogEntry> {
  return new Map(catalog.map((m) => [m.modelId, m]));
}

/** Resolves positive catalog rates for a model when catalog fallback is enabled. */
export function resolveSettingPricing(
  modelId: string,
  catalogById: ReadonlyMap<string, ModelCatalogEntry>,
  allowCatalogLookup = true,
): EvalModelPricing | undefined {
  if (!allowCatalogLookup) return undefined;
  const direct = catalogById.get(modelId);
  if (direct) return hasPositivePricing(direct) ? direct : undefined;
  const aliased = catalogById.get(resolveModelAlias(modelId));
  if (aliased) return hasPositivePricing(aliased) ? aliased : undefined;
  const fallback = getDefaultModelPricing(modelId);
  return hasPositivePricing(fallback) ? fallback : undefined;
}

/** Estimated cost of one task for one setting (for one try). */
export function estimateTaskCostForSetting(
  setting: EvalSetting,
  task: TaskLikeForEstimate,
  prices: ReadonlyMap<string, number>,
  catalogById: ReadonlyMap<string, ModelCatalogEntry>,
  options: { isQuick?: boolean; allowCatalogLookup?: boolean } = {},
): { usd: number; source: 'history' | 'catalog' | 'none'; difficulty: EvalTaskDifficulty } {
  const difficulty = classifyTaskDifficulty(task, options.isQuick);
  const weight = taskDifficultyWeight(difficulty);
  const hist = prices.get(settingKey(setting));
  if (hist !== undefined && hist > 0) {
    return { usd: hist * weight, source: 'history', difficulty };
  }
  const pricing = resolveSettingPricing(setting.modelId, catalogById, options.allowCatalogLookup ?? catalogById.size > 0);
  if (!pricing) return { usd: 0, source: 'none', difficulty };
  if (
    task.executionMode === 'single_shot' &&
    task.baseline &&
    task.baseline.inputTokens + task.baseline.outputTokens + task.baseline.thinkingTokens > 0
  ) {
    return {
      usd: estimateTaskCostUsd(
        pricing,
        {
          inputTokens: task.baseline.inputTokens,
          cachedInputTokens: task.baseline.cachedTokens,
          outputTokens: task.baseline.outputTokens,
          thinkingTokens: task.baseline.thinkingTokens,
        },
        setting.effort,
      ),
      source: 'catalog',
      difficulty,
    };
  }
  return { usd: estimateTaskCostUsd(pricing, difficulty, setting.effort), source: 'catalog', difficulty };
}

export interface TaskCostEstimate {
  title: string;
  difficulty: EvalTaskDifficulty;
  weight: number;
  usdPerTry: number;
  totalUsd: number;
}

export interface SettingCostEstimate {
  setting: EvalSetting;
  source: 'history' | 'catalog' | 'none';
  standardAttemptUsd: number;
  perAttemptCapUsd: number;
  totalUsd: number;
}

export interface EstimateRunOptions {
  catalog?: readonly ModelCatalogEntry[];
  taskItems?: readonly TaskLikeForEstimate[];
  isQuick?: boolean;
}

export interface RunEstimate {
  /** Cost of the priced settings (past prices plus catalog estimates when catalog is supplied). */
  usd: number;
  priced: number;
  unpriced: number;
  /** How many priced settings fell back to catalog list prices because past runs were unavailable. */
  catalogPriced?: number;
  /** Individual estimate for each chosen task when `taskItems` are supplied. */
  perTask?: TaskCostEstimate[];
  /** Per-setting totals and model-scaled per-attempt spend caps. */
  bySetting?: SettingCostEstimate[];
  /** Lowest and highest per-attempt spend caps across selected settings. */
  minPerAttemptUsd?: number;
  maxPerAttemptUsd?: number;
  /** Average cost of one task across all priced settings (for one try). */
  perTaskAvgUsd?: number;
}

export function estimateRun(
  settings: readonly EvalSetting[],
  tasks: number,
  tries: number,
  prices: ReadonlyMap<string, number>,
  options?: EstimateRunOptions,
): RunEstimate {
  const allowCatalog = Boolean(options?.catalog && options.catalog.length > 0);
  const catalogById = allowCatalog ? buildCatalogPriceMap(options!.catalog!) : new Map<string, ModelCatalogEntry>();
  const taskItems = options?.taskItems;
  const count = taskItems ? taskItems.length : Math.max(0, tasks);

  let priced = 0;
  let catalogPriced = 0;
  const settingMeta = settings.map((setting) => {
    const hist = prices.get(settingKey(setting));
    const pricing = resolveSettingPricing(setting.modelId, catalogById, allowCatalog);
    const perAttemptCapUsd = computePerAttemptBudgetUsd(pricing, setting.effort);
    if (hist !== undefined && hist > 0) {
      priced += 1;
      return { setting, source: 'history' as const, standardAttemptUsd: hist, perAttemptCapUsd, totalUsd: 0 };
    }
    if (pricing) {
      const standardAttemptUsd = estimateTaskCostUsd(pricing, 'standard', setting.effort);
      if (standardAttemptUsd > 0) {
        priced += 1;
        catalogPriced += 1;
        return { setting, source: 'catalog' as const, standardAttemptUsd, perAttemptCapUsd, totalUsd: 0 };
      }
    }
    return { setting, source: 'none' as const, standardAttemptUsd: 0, perAttemptCapUsd, totalUsd: 0 };
  });

  if (!taskItems) {
    const total = settingMeta.reduce((sum, s) => sum + s.standardAttemptUsd, 0) * count * tries;
    const bySetting: SettingCostEstimate[] = settingMeta.map((s) => ({
      ...s,
      totalUsd: s.standardAttemptUsd * count * tries,
    }));
    const caps = bySetting.map((s) => s.perAttemptCapUsd);
    return {
      usd: total,
      priced,
      unpriced: settings.length - priced,
      catalogPriced,
      bySetting,
      minPerAttemptUsd: caps.length > 0 ? Math.min(...caps) : EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
      maxPerAttemptUsd: caps.length > 0 ? Math.max(...caps) : EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
      perTaskAvgUsd: settingMeta.reduce((sum, s) => sum + s.standardAttemptUsd, 0),
    };
  }

  const perTask: TaskCostEstimate[] = [];
  let grandTotal = 0;
  for (const task of taskItems) {
    const difficulty = classifyTaskDifficulty(task, options?.isQuick);
    const weight = taskDifficultyWeight(difficulty);
    let usdPerTry = 0;
    for (const entry of settingMeta) {
      if (entry.source === 'none') continue;
      const cell = estimateTaskCostForSetting(entry.setting, task, prices, catalogById, {
        isQuick: options?.isQuick,
        allowCatalogLookup: allowCatalog,
      });
      usdPerTry += cell.usd;
      entry.totalUsd += cell.usd * tries;
    }
    const totalUsd = usdPerTry * tries;
    grandTotal += totalUsd;
    perTask.push({ title: task.title, difficulty, weight, usdPerTry, totalUsd });
  }

  const caps = settingMeta.map((s) => s.perAttemptCapUsd);
  return {
    usd: grandTotal,
    priced,
    unpriced: settings.length - priced,
    catalogPriced,
    perTask,
    bySetting: settingMeta,
    minPerAttemptUsd: caps.length > 0 ? Math.min(...caps) : EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
    maxPerAttemptUsd: caps.length > 0 ? Math.max(...caps) : EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
    perTaskAvgUsd: count > 0 ? perTask.reduce((sum, t) => sum + t.usdPerTry, 0) / count : 0,
  };
}

/** How many full tasks per model fit inside `limitUsd` at the estimated per-task cost. */
export function estimatedTasksPerModel(cost: RunEstimate, taskCount: number, limitUsd: number): number {
  if (taskCount <= 0 || !Number.isFinite(limitUsd) || limitUsd <= 0) return 0;
  if (cost.priced === 0 || cost.usd <= 0) return taskCount;
  if (cost.perTask && cost.perTask.length > 0) {
    let spent = 0;
    let covered = 0;
    for (const item of cost.perTask) {
      if (spent + item.totalUsd <= limitUsd + 1e-9) {
        spent += item.totalUsd;
        covered += 1;
      } else {
        break;
      }
    }
    return covered;
  }
  const perTask = cost.usd / taskCount;
  return perTask > 0 ? Math.min(taskCount, Math.floor((limitUsd + 1e-9) / perTask)) : taskCount;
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
  catalog,
  taskItems,
  quickTaskItems,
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
  /** Optional catalog so settings without past runs still get one-click savings using list prices. */
  catalog?: readonly ModelCatalogEntry[];
  taskItems?: readonly TaskLikeForEstimate[];
  quickTaskItems?: readonly TaskLikeForEstimate[];
}): Saving[] {
  const currentEst = estimateRun(settings, tasks, tries, prices, { catalog, taskItems });
  const quickEst =
    quickTasks > 0
      ? estimateRun(settings, quickTasks, tries, prices, { catalog, taskItems: quickTaskItems, isQuick: true })
      : null;
  const oneTryEst = tries > 1 ? estimateRun(settings, tasks, 1, prices, { catalog, taskItems }) : null;
  const hasUnpriced = currentEst.unpriced > 0;
  const bySetting = currentEst.bySetting ?? [];
  const [dearest] = [...bySetting].sort((a, b) => b.totalUsd - a.totalUsd);
  const headroom = currentEst.maxPerAttemptUsd ?? EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD;
  const enough = Math.ceil(currentEst.usd + headroom);
  const ways: Saving[] = [
    ...(settings.length > minSettings && dearest && dearest.totalUsd > 0
      ? [{ kind: 'remove' as const, setting: dearest.setting, savesUsd: dearest.totalUsd }]
      : []),
    ...(quickEst && quickTasks < tasks
      ? [{ kind: 'quick' as const, costUsd: quickEst.usd, atLeast: hasUnpriced }]
      : []),
    ...(oneTryEst ? [{ kind: 'one_try' as const, costUsd: oneTryEst.usd, atLeast: hasUnpriced }] : []),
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
  const cap = cost.maxPerAttemptUsd ?? EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD;
  if (cost.unpriced > 0) {
    const what = cost.priced === 0 ? 'No past price yet.' : `${cost.unpriced} of ${known} have no listed price.`;
    return attempts * cap > limitUsd
      ? `${what} Your limit may cover only part of the tasks.`
      : `${what} One attempt can cost up to ${usd(cap)}.`;
  }
  const fromCatalog = (cost.catalogPriced ?? 0) > 0;
  if (cost.usd + cap > limitUsd) {
    return fromCatalog
      ? 'Estimated from list prices. Close to your limit, so the last attempts may not run.'
      : 'This is close to your limit, so the last attempts may not run.';
  }
  if (fromCatalog) {
    return 'Estimated from list prices. The run stops at your limit.';
  }
  return null;
}

// Budget pre-flight -----------------------------------------------------------

export interface PreflightScopeLike {
  scope?: string;
  scopeType?: string;
  scopeId?: string;
  scopeName?: string;
  spentUsd?: number;
  effectiveLimitUsd?: number;
  uncapped?: boolean;
  utilizationPct?: number;
  projectedSpendUsd?: number;
  projectedUtilizationPct?: number;
  downgradePct?: number;
  hardStopPct?: number;
  autoDowngradeEnabled?: boolean;
  enforcementMode?: string;
  blocking?: boolean;
  reason?: string | null;
}

export interface PreflightWarningLike {
  scope?: string;
  scopeType?: string;
  scopeId?: string;
  scopeName?: string;
  severity?: string;
  utilizationPct?: number;
  projectedUtilizationPct?: number;
  message?: string;
}

export interface PreflightResultLike {
  ok?: boolean;
  blocked?: boolean;
  autoDowngradeEnabled?: boolean;
  scopes?: readonly PreflightScopeLike[];
  blockingScopes?: readonly PreflightScopeLike[];
  warnings?: readonly PreflightWarningLike[];
  message?: string | null;
}

export interface BudgetPreflightBanner {
  severity: 'blocked' | 'warning';
  title: string;
  lines: string[];
  /** Inline reason disabling Start when an enforced enclosing budget blocks the run. */
  blockProblem: string | null;
}

const scopeKindLabel = (scopeType?: string): string => {
  switch (scopeType) {
    case 'team':
      return 'team';
    case 'bu':
      return 'business unit';
    case 'org':
      return 'organization';
    default:
      return 'monthly';
  }
};

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Safely extracts a pre-flight result payload returned by `fetchEvalPreflight`. */
export function parsePreflightResult(raw: unknown): PreflightResultLike | null {
  const rec = asObj(raw);
  if (!rec) return null;
  return {
    ok: typeof rec.ok === 'boolean' ? rec.ok : undefined,
    blocked: typeof rec.blocked === 'boolean' ? rec.blocked : undefined,
    autoDowngradeEnabled:
      typeof rec.autoDowngradeEnabled === 'boolean' ? rec.autoDowngradeEnabled : undefined,
    scopes: Array.isArray(rec.scopes) ? (rec.scopes as PreflightScopeLike[]) : undefined,
    blockingScopes: Array.isArray(rec.blockingScopes) ? (rec.blockingScopes as PreflightScopeLike[]) : undefined,
    warnings: Array.isArray(rec.warnings) ? (rec.warnings as PreflightWarningLike[]) : undefined,
    message: typeof rec.message === 'string' ? rec.message : null,
  };
}

/** Turns enclosing team, business unit, and organization budget status into a plain-English launcher banner. */
export function summarizeBudgetPreflight({
  overviewBlocked = false,
  overviewWarnings = [],
  preflight = null,
  limitUsd = 0,
  autoDowngradeEnabled = true,
}: {
  overviewBlocked?: boolean;
  overviewWarnings?: readonly PreflightWarningLike[];
  preflight?: PreflightResultLike | null;
  limitUsd?: number;
  /** When false, scopes only block at `hardStopPct` instead of 90% or `downgradePct`. */
  autoDowngradeEnabled?: boolean;
}): BudgetPreflightBanner | null {
  const addUsd = Number.isFinite(limitUsd) && limitUsd > 0 ? limitUsd : 0;
  const effectiveAutoDowngrade = preflight?.autoDowngradeEnabled ?? autoDowngradeEnabled;
  const lines: string[] = [];
  const seenScopes = new Set<string>();
  let blocked = false;
  let alreadyTightBlocked = false;
  let hardStopped = false;
  let highPct = false;

  const scopes = preflight?.scopes ?? [];
  for (const s of scopes) {
    if (s.uncapped) continue;
    const pct = Number(s.utilizationPct ?? 0);
    const spent = Number(s.spentUsd ?? 0);
    const cap = Number(s.effectiveLimitUsd ?? 0);
    const projectedFromLimit = cap > 0 && addUsd > 0 ? ((spent + addUsd) / cap) * 100 : pct;
    const projected = addUsd > 0 ? Math.max(Number(s.projectedUtilizationPct ?? 0), projectedFromLimit) : pct;
    const downgradePct = Number(s.downgradePct ?? PREFLIGHT_BLOCK_PCT);
    const hardStopPct = Number(s.hardStopPct ?? 100);
    const enforce = s.enforcementMode !== 'shadow';
    const scopeAutoDowngrade = s.autoDowngradeEnabled ?? effectiveAutoDowngrade;
    const label = scopeKindLabel(s.scopeType);
    const name = s.scopeName?.trim() || s.scopeId?.trim() || '';
    const subject = name ? `${label} ${name}` : label;
    const capText = cap > 0 ? ` (${usdShort(Math.round(spent))} of ${usdShort(Math.round(cap))})` : '';
    const key = `${s.scopeType ?? ''}:${s.scopeId ?? name}`;

    const isAlreadyExhausted = pct >= hardStopPct;
    const isExhausted = isAlreadyExhausted || (addUsd > 0 && projected >= hardStopPct);
    const alreadyTight = isAlreadyExhausted || (scopeAutoDowngrade && (pct >= PREFLIGHT_BLOCK_PCT || pct >= downgradePct));
    const crossesDowngrade =
      scopeAutoDowngrade && addUsd > 0 && (projected >= PREFLIGHT_BLOCK_PCT || projected >= downgradePct);

    if ((scopeAutoDowngrade && s.blocking) || isExhausted || alreadyTight || crossesDowngrade) {
      seenScopes.add(key);
      if (isExhausted) hardStopped = true;
      highPct = true;
      if (enforce) {
        blocked = true;
        if (alreadyTight) alreadyTightBlocked = true;
      }
      const showProjected = addUsd > 0 && !alreadyTight && projected > pct + 0.5;
      const reasonLine = showProjected
        ? `The ${subject} monthly budget is ${Math.round(pct)}% used${capText}. Adding this ${usdShort(addUsd)} run limit would reach ${Math.round(projected)}%.`
        : `The ${subject} monthly budget is ${Math.round(pct)}% used${capText}.`;
      const outcome = scopeAutoDowngrade
        ? 'The run would be stopped or switched to a cheaper model.'
        : 'The run would be stopped.';
      const monitoringOutcome = scopeAutoDowngrade
        ? 'It is in monitoring mode now, and a live cap would stop or switch the run to a cheaper model.'
        : 'It is in monitoring mode now, and a live cap would stop the run.';
      lines.push(`${reasonLine} ${enforce ? outcome : monitoringOutcome}`);
    } else if (pct >= PREFLIGHT_WARN_PCT || projected >= PREFLIGHT_WARN_PCT) {
      seenScopes.add(key);
      const shown = Math.round(Math.max(pct, projected));
      lines.push(
        projected > pct + 0.5 && addUsd > 0
          ? `The ${subject} monthly budget would reach ${shown}% with this ${usdShort(addUsd)} limit.`
          : `The ${subject} monthly budget is ${shown}% used${capText}.`,
      );
    }
  }

  const warnings = preflight?.warnings ?? overviewWarnings;
  const warnBlockPct = effectiveAutoDowngrade ? PREFLIGHT_BLOCK_PCT : 100;
  for (const w of warnings) {
    const key = `${w.scopeType ?? ''}:${w.scopeId ?? w.scopeName ?? ''}`;
    if (seenScopes.has(key)) continue;
    const pct = Number(w.utilizationPct ?? 0);
    const projected = addUsd > 0 ? Number(w.projectedUtilizationPct ?? pct) : pct;
    const isBlocking =
      w.severity === 'blocking' || pct >= warnBlockPct || (addUsd > 0 && projected >= warnBlockPct);
    if (isBlocking) {
      highPct = true;
      if (pct >= 100 || projected >= 100) hardStopped = true;
      if (w.severity === 'blocking') {
        blocked = true;
        if (pct >= warnBlockPct) alreadyTightBlocked = true;
      }
    }
    const label = scopeKindLabel(w.scopeType);
    const name = w.scopeName?.trim() || w.scopeId?.trim() || '';
    const subject = name ? `${label} ${name}` : label;
    if (pct > 0) {
      const shownPct = Math.round(pct);
      const shownProjected = Math.round(projected);
      const projText = addUsd > 0 && shownProjected > shownPct ? ` (${shownProjected}% with this run)` : '';
      lines.push(
        isBlocking
          ? `The ${subject} monthly budget is ${shownPct}% used${projText}. ${effectiveAutoDowngrade ? 'The run would be stopped or switched to a cheaper model.' : 'The run would be stopped.'}`
          : `The ${subject} monthly budget is ${shownPct}% used${projText}.`,
      );
    } else if (w.message?.trim()) {
      lines.push(w.message.trim());
    }
  }

  if (preflight?.blocked === true || (preflight === null && overviewBlocked)) {
    blocked = true;
    if (lines.length === 0) {
      lines.push(
        preflight?.message?.trim() ||
          'An enclosing monthly budget is at or above 90% used. The run would be stopped or switched to a cheaper model.',
      );
    }
  }

  if (lines.length === 0) return null;

  const actionHint = alreadyTightBlocked
    ? 'Raise the monthly budget before starting.'
    : 'Raise the monthly budget or lower the run limit before starting.';

  return {
    severity: blocked ? 'blocked' : 'warning',
    title: hardStopped
      ? 'Monthly budget limit reached'
      : highPct || blocked
        ? 'Monthly budget is almost used up'
        : 'Monthly budget is nearing its limit',
    lines: [...lines, ...(blocked ? [actionHint] : [])],
    blockProblem: blocked ? actionHint : null,
  };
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
  affordableTasks,
  allowPartial = false,
  budgetBlockedMessage,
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
  /** Estimated tasks per model that fit in `limitUsd`, when prices are known. */
  affordableTasks?: number;
  /** When true, allows starting a run whose limit covers fewer than all tasks (still requires at least 1 task per model). */
  allowPartial?: boolean;
  /** Non-null when an enforced enclosing budget blocks launching. */
  budgetBlockedMessage?: string | null;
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
  if (
    affordableTasks !== undefined &&
    affordableTasks <= 0 &&
    (tasks >= MIN_AFFORDABLE_TASKS_PER_MODEL || allowPartial)
  ) {
    return `Your ${usdShort(limitUsd)} limit cannot pay for a single task per model. Raise the limit or pick cheaper models.`;
  }
  if (
    !allowPartial &&
    tasks >= MIN_AFFORDABLE_TASKS_PER_MODEL &&
    affordableTasks !== undefined &&
    affordableTasks < MIN_AFFORDABLE_TASKS_PER_MODEL
  ) {
    return `Your ${usdShort(limitUsd)} limit pays for about ${pluralize(affordableTasks, 'task')} per model. Raise the limit or pick fewer tasks or cheaper models to cover at least ${MIN_AFFORDABLE_TASKS_PER_MODEL}.`;
  }
  if (budgetBlockedMessage) return budgetBlockedMessage;
  if (reasonMissing) return 'Say why you need these prompts.';
  if (confirmMissing) return 'Confirm first that the prompts may leave Google Cloud.';
  return null;
}
