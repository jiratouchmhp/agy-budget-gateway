/** Turns a finished run into what the Evaluations page shows. Scores, picks and sentences come from `@agy/shared`. */
import {
  EVAL_EFFORTS,
  EVAL_EFFORT_LABELS,
  RANKING_MIN_SOLVE_RATE,
  buildSettingResults,
  buildUntestedResults,
  cleanBaseModelDisplayName,
  evalAnswer,
  evalMeasureValue,
  isScoredTrial,
  isStopTask,
  isTestedCase,
  pickStepUp,
  resolveModelEffortLevels,
  settingKey,
  type EvalAnswer,
  type EvalCase,
  type EvalEffort,
  type EvalMeasure,
  type EvalNames,
  type EvalRun,
  type EvalRunDetail,
  type EvalSetting,
  type EvalTeamDefault,
  type EvalTrial,
  type ModelCatalogEntry,
  type SettingMeta,
  type SettingResult,
  type UntestedResult,
} from '@agy/shared';
import { isEvalRunActive } from '../../../api/evals';
import {
  formatDisplayCurrency,
  getActiveDisplayCurrency,
  isLocalDisplayCurrencyActive,
} from '../../../utils/format';
import { inferVendorFromModel } from '../../icons/BrandIcons';

// Numbers -------------------------------------------------------------------

/** Formats a USD amount in the active org display currency (e.g. "$0.09", "$0.053", "$82.10", "<$0.001"). */
export function usd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (isLocalDisplayCurrencyActive()) {
    if (v <= 0) return formatDisplayCurrency(0);
    const { currency, rate } = getActiveDisplayCurrency();
    const local = v * rate;
    if (currency === 'JPY' || currency === 'IDR') {
      if (local < 0.01) return `<${formatDisplayCurrency(0.01 / rate, { decimals: 2 })}`;
      if (local < 1) return formatDisplayCurrency(v, { decimals: 2 });
      return formatDisplayCurrency(v, { decimals: 0 });
    }
    if (local < 0.001) return `<${formatDisplayCurrency(0.001 / rate, { decimals: 3 })}`;
    if (local < 0.1) return formatDisplayCurrency(v, { decimals: 3 }).replace(/0$/, '');
    if (local < 100) return formatDisplayCurrency(v, { decimals: 2 });
    return formatDisplayCurrency(v);
  }
  if (v <= 0) return formatDisplayCurrency(0, { decimals: 2 });
  if (v < 0.001) return `<${formatDisplayCurrency(0.001, { decimals: 3 })}`;
  if (v < 0.1) return formatDisplayCurrency(v, { decimals: 3 }).replace(/0$/, '');
  return formatDisplayCurrency(v, { decimals: 2 });
}

/** Compact currency string without trailing ".00" for whole-unit values (e.g. "$2", "$2.50"). */
export function usdShort(v: number): string {
  if (!Number.isFinite(v)) return '—';
  if (isLocalDisplayCurrencyActive()) {
    const { rate } = getActiveDisplayCurrency();
    const local = v * rate;
    if (Number.isFinite(local) && Math.abs(local - Math.round(local)) < 1e-6) {
      return formatDisplayCurrency(v, { decimals: 0 });
    }
    return usd(v);
  }
  return Number.isInteger(v) ? formatDisplayCurrency(v, { decimals: 0 }) : usd(v);
}

/** "45s", "1m 10s", "1h 05m". */
export function duration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1000) return '<1s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const two = (n: number) => String(n).padStart(2, '0');
  if (s < 3600) return `${Math.floor(s / 60)}m ${two(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`;
}

/** An axis number: "30s", "2m", "1h". */
export function durationTick(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return s % 60 === 0 ? `${s / 60}m` : duration(ms);
  return s % 3600 === 0 ? `${s / 3600}h` : duration(ms);
}

/** "840", "9K", "92K", "1.2M". */
export function tokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 999_500) return `${n < 10_000 ? Number((n / 1000).toFixed(1)) : Math.round(n / 1000)}K`;
  return `${Number((n / 1_000_000).toFixed(1))}M`;
}

export const steps = (n: number): string => {
  if (!Number.isFinite(n)) return '—';
  return n > 0 && n < 10 ? String(Number(n.toFixed(1))) : String(Math.round(n));
};

export const percent = (rate: number): string => `${Math.round(rate * 100)}%`;

// Names and colours ---------------------------------------------------------

/** One colour per model, in the order the run lists them. Distinct from the blue heatmap ramp and red/green status dots. */
const MODEL_COLORS = [
  'var(--viz-1)',
  'var(--viz-2)',
  'var(--viz-3)',
  'var(--viz-4)',
  'var(--chart-orange)',
  'var(--viz-5)',
  'var(--viz-6)',
  'var(--subtle)',
];

const ACRONYMS = new Set(['gpt', 'glm', 'ai', 'api', 'sdk', 'oss', 'xl']);

/** Turns a raw model ID without a catalog entry (for example `claude-opus-5-6`) into `Claude Opus 5.6`. */
export function formatUnknownModelId(modelId: string): string {
  const bare = modelId.trim().replace(/^(?:vertex_ai|openai|anthropic|publishers\/[^/]+\/models)\//i, '');
  const parts = bare.split(/[-_]+/).filter(Boolean);
  if (parts.length === 0) return modelId;
  const out: string[] = [];
  for (const raw of parts) {
    const low = raw.toLowerCase();
    const prev = out[out.length - 1];
    if (/^\d+$/.test(raw) && prev && /^(?:GPT-)?\d+$/.test(prev)) {
      out[out.length - 1] = `${prev}.${raw}`;
    } else if (/^\d/.test(raw) && prev === 'GPT') {
      out[out.length - 1] = `GPT-${raw}`;
    } else if (ACRONYMS.has(low)) {
      out.push(low.toUpperCase());
    } else {
      out.push(raw.charAt(0).toUpperCase() + raw.slice(1));
    }
  }
  return out.join(' ');
}

export interface RunModels {
  meta: Map<string, SettingMeta>;
  /** "Gemini 4 Hydrogen" */
  nameOf: (modelId: string) => string;
  /** Without the family name when that stays unambiguous: "Hydrogen". */
  shortOf: (modelId: string) => string;
  /** "Hydrogen · High", or just the short name of a model without effort levels. */
  labelOf: (setting: EvalSetting) => string;
  /** Every effort level the model has, tested or not. `default` alone for a model without levels. */
  levelsOf: (modelId: string) => EvalEffort[];
  /** True when the model exists in the active catalog and can be launched from `+` cells. */
  inCatalog: (modelId: string) => boolean;
  colorOf: (modelId: string) => string;
  /** The colour of the model, stronger with more effort, so that two levels of one model can be told apart. */
  shadeOf: (setting: EvalSetting) => string;
}

export function runModels(
  run: Pick<EvalRunDetail, 'settings' | 'targetModels' | 'trials' | 'leaderboard'>,
  catalog: readonly ModelCatalogEntry[],
): RunModels {
  const settings = [...(run.settings ?? []), ...run.trials];
  const ids = [...new Set([...settings.map((s) => s.modelId), ...run.targetModels])];
  const meta = new Map<string, SettingMeta>();
  for (const id of ids) {
    const known =
      catalog.find((m) => m.modelId === id) ?? run.leaderboard?.find((m) => m.modelId === id);
    const hasName = typeof known?.displayName === 'string' && known.displayName.trim().length > 0;
    meta.set(id, {
      displayName: hasName ? cleanBaseModelDisplayName(known!.displayName, id) : formatUnknownModelId(id),
      provider: inferVendorFromModel(id, known?.provider),
    });
  }
  const nameOf = (id: string) => meta.get(id)?.displayName ?? id;
  const strip = (name: string) => name.replace(/^(?:Gemini|Claude|GPT)[\s-]+(?:\d+(?:\.\d+)?\s+)?(?=[A-Za-z])/, '');
  const shorts = ids.map((id) => strip(nameOf(id)));
  const unique = new Set(shorts).size === shorts.length;
  const shortOf = (id: string) => (unique ? strip(nameOf(id)) : nameOf(id));
  const colorOf = (id: string) => MODEL_COLORS[Math.max(0, ids.indexOf(id)) % MODEL_COLORS.length];
  const tested = new Map(
    ids.map((id) => [id, EVAL_EFFORTS.filter((e) => settings.some((s) => s.modelId === id && s.effort === e))]),
  );
  const catalogIds = new Set(catalog.map((m) => m.modelId));
  const levelsOf = (id: string): EvalEffort[] => {
    const own = tested.get(id) ?? [];
    // A run from before effort levels tested the model as it is, whatever levels it has now.
    if (own.includes('default')) return own;
    const entry = catalog.find((m) => m.modelId === id);
    const known: readonly string[] = entry
      ? resolveModelEffortLevels(entry)
      : own.length > 0
        ? resolveModelEffortLevels({ modelId: id, provider: meta.get(id)?.provider })
        : [];
    const levels = EVAL_EFFORTS.filter((e) => own.includes(e) || known.includes(e));
    return levels.length > 0 ? levels : ['default'];
  };
  return {
    meta,
    nameOf,
    shortOf,
    labelOf: ({ modelId, effort }) => [shortOf(modelId), effortText(effort)].filter(Boolean).join(' · '),
    levelsOf,
    inCatalog: (id) => catalogIds.has(id),
    colorOf,
    shadeOf: ({ modelId, effort }) => shade(colorOf(modelId), tested.get(modelId) ?? [], effort),
  };
}

/**
 * Separates effort levels of the same model in oklch so nearby levels (such as Medium vs High)
 * stay easy to tell apart in pills, dot strips, and bars without bleaching in dark mode.
 */
function shade(color: string, levels: readonly EvalSetting['effort'][], effort: EvalSetting['effort']): string {
  if (levels.length < 2) return color;
  const idx = levels.indexOf(effort);
  if (idx < 0) return color;
  const offset = idx - (levels.length - 1) / 2;
  if (Math.abs(offset) < 1e-9) return color;
  const lShift = levels.length === 2 ? (offset < 0 ? 0.11 : -0.15) : Math.max(-0.22, Math.min(0.18, -offset * 0.13));
  const hShift = offset > 0 ? Math.min(20, offset * 14) : Math.max(-16, offset * 12);
  const exprL =
    lShift >= 0
      ? `clamp(0.46, calc(l + ${lShift}), 0.86)`
      : `clamp(0.28, calc(l - ${Math.abs(lShift)}), 0.68)`;
  const exprH = hShift >= 0 ? `calc(h + ${hShift})` : `calc(h - ${Math.abs(hShift)})`;
  return `oklch(from ${color} ${exprL} c ${exprH})`;
}

/** Empty for a model without effort levels, so old runs show no effort words. */
export const effortText = (effort: EvalSetting['effort']): string =>
  effort === 'default' ? '' : EVAL_EFFORT_LABELS[effort];

export const byEffort = (a: { setting: EvalSetting }, b: { setting: EvalSetting }): number =>
  EVAL_EFFORTS.indexOf(a.setting.effort) - EVAL_EFFORTS.indexOf(b.setting.effort);

// The state of a run --------------------------------------------------------

export type RunPhase =
  | 'starting'
  | 'running'
  | 'finished'
  | 'stopped_at_cap'
  | 'failed_to_start'
  | 'failed'
  | 'canceled';

export function runPhase(run: EvalRun & { trials?: readonly EvalTrial[] }): RunPhase {
  const trials = run.trials ?? [];
  const begun = run.completedTrials > 0 || trials.some((t) => t.status !== 'pending');
  if (isEvalRunActive(run.status)) {
    return !begun && run.runnerState !== 'running' ? 'starting' : 'running';
  }
  if (run.status === 'canceled') return 'canceled';
  if (/spend limit/i.test(run.statusReason ?? '')) return 'stopped_at_cap';
  if (run.status === 'failed') {
    return trials.some(isScoredTrial) || run.completedTrials > 0 ? 'failed' : 'failed_to_start';
  }
  return 'finished';
}

export const PHASE_CHIP: Record<RunPhase, { label: string; tone: 'good' | 'blue' | 'warn' | 'bad' | 'plain' }> = {
  starting: { label: 'Starting', tone: 'blue' },
  running: { label: 'Running', tone: 'blue' },
  finished: { label: 'Finished', tone: 'good' },
  stopped_at_cap: { label: 'Stopped at the spend cap', tone: 'warn' },
  failed_to_start: { label: 'Did not start', tone: 'bad' },
  failed: { label: 'Stopped early', tone: 'bad' },
  canceled: { label: 'Canceled', tone: 'plain' },
};

/** What the chip next to the run says. A run without a runner is not going anywhere until someone continues it. */
export function phaseChip(run: EvalRunDetail): (typeof PHASE_CHIP)[RunPhase] {
  return isEvalRunActive(run.status) && canContinue(run) ? { label: 'Paused', tone: 'warn' } : PHASE_CHIP[runPhase(run)];
}

/** True when the runner can pick up where it stopped. */
export function canContinue(run: EvalRunDetail): boolean {
  return (
    run.harness === 'agy' &&
    (run.status === 'failed' || (isEvalRunActive(run.status) && run.runnerState === 'stopped')) &&
    run.trials.some((t) => t.status === 'pending' || t.status === 'running')
  );
}

// What the cards show ---------------------------------------------------------

/**
 * What every card on the page gets, as `{ view }`. A click on something that has attempts behind it calls
 * `onOpen` with an `AuditStart` from `EvalTrialAuditDrawer`.
 */
export interface EvalView {
  /** Names and colours. Use `models.labelOf` for a label and `models.shadeOf` for the colour of a setting. */
  models: RunModels;
  /** Short names for the sentences in `@agy/shared`: "Hydrogen High" and "Hydrogen". */
  names: EvalNames;
  /** The settings that are switched on, best score first. Cards show only these. */
  results: SettingResult[];
  /** Every setting of the run, also the ones switched off, in the same order. */
  all: SettingResult[];
  /** Every attempt and task of the run, also of settings that are switched off. */
  trials: readonly EvalTrial[];
  cases: readonly EvalCase[];
  harness: EvalRun['harness'];
  answer: EvalAnswer;
  /** The recommended setting, the same object as in `results`. Null when none is named. */
  best: SettingResult | null;
  /** What the organization used most in the last 30 days. It may not be part of this run. */
  mostUsed: EvalSetting | null;
  /** Cost and time on the tasks without tests, for the settings that are switched on. */
  untested: UntestedResult[];
  untestedTasks: number;
  /** Tasks that count in the solved rate. */
  codingTasks: number;
}

export function buildEvalView(
  run: EvalRunDetail,
  catalog: readonly ModelCatalogEntry[],
  teamDefault: EvalTeamDefault | null = null,
  /** Keys of the settings that are switched off. */
  off: ReadonlySet<string> = new Set(),
): EvalView {
  const models = runModels(run, catalog);
  const names: EvalNames = {
    say: ({ modelId, effort }) => [models.shortOf(modelId), effortText(effort)].filter(Boolean).join(' '),
    model: models.shortOf,
  };
  const on = (r: { setting: EvalSetting }) => !off.has(settingKey(r.setting));
  const all = buildSettingResults(run.trials, run.cases, models.meta, run.harness);
  const results = all.filter(on);
  const mostUsed = teamDefault && { modelId: teamDefault.modelId, effort: teamDefault.effort };
  const answer = evalAnswer(results, names, mostUsed);
  const tested = run.cases.filter((c) => isTestedCase(c, run.harness));
  return {
    models,
    names,
    results,
    all,
    trials: run.trials,
    cases: run.cases,
    harness: run.harness,
    answer,
    best: answer.best,
    mostUsed,
    untested: buildUntestedResults(run.trials, run.cases, models.meta, run.harness).filter(on),
    untestedTasks: run.cases.length - tested.length,
    codingTasks: tested.filter((c) => !isStopTask(c)).length,
  };
}

/** Below this solve rate the page should not crown a winner; suggest stronger models or higher effort instead. */
export const MIN_PICK_SOLVE_RATE = RANKING_MIN_SOLVE_RATE;

export function isTooLowToPick(best: SettingResult | null): boolean {
  return best !== null && (best.solveRate < MIN_PICK_SOLVE_RATE - 1e-9 || (best.solved <= 1 && best.attempts >= 5));
}

/** True when the top settings are statistically tied and none is strictly cheaper per task. */
export function isUnbrokenTie(answer: Pick<EvalAnswer, 'qualityTied' | 'pickedForCost'>): boolean {
  return Boolean(answer.qualityTied && !answer.pickedForCost);
}

/** True when a single setting should be highlighted as the chosen pick (never on a low-score run or unbroken tie). */
export function isSolePick(view: Pick<EvalView, 'best' | 'answer'>, row: SettingResult): boolean {
  if (isTooLowToPick(view.best) || view.best !== row) return false;
  return !isUnbrokenTie(view.answer);
}

// Budget-capped attempts ----------------------------------------------------

/** Shared display state for attempts cut off by the per-attempt spend cap (kept apart from not solved). */
export const BUDGET_CAPPED_STATE = {
  label: 'Stopped at limit',
  tone: 'warn' as const,
  note: 'Stopped by the per-attempt spend cap. Kept apart from not solved.',
} as const;

/** True when an attempt was stopped by the per-attempt spend cap. */
export function isBudgetCappedTrial(trial: Pick<EvalTrial, 'status'> | null | undefined): boolean {
  return trial?.status === 'budget_capped';
}

/** Number of coding-task attempts stopped at the per-attempt spend cap for one setting. */
export function budgetCappedOf(result: Pick<SettingResult, 'budgetCappedCount'> | null | undefined): number {
  return result?.budgetCappedCount ?? 0;
}

/** True when a setting has scored attempts or attempts stopped at the per-attempt spend cap. */
export function hasMeasuredOrCapped(
  result: Pick<SettingResult, 'attempts' | 'budgetCappedCount'> | null | undefined,
): boolean {
  return Boolean(result && (result.attempts > 0 || budgetCappedOf(result) > 0));
}

/** Total number of attempts stopped at the per-attempt spend cap across settings. */
export function totalBudgetCapped(results: readonly Pick<SettingResult, 'budgetCappedCount'>[]): number {
  return results.reduce((sum, r) => sum + budgetCappedOf(r), 0);
}

/** Plain-English count text, for example "2 stopped at limit". */
export function budgetCappedLabel(count: number): string {
  return `${count.toLocaleString('en-US')} stopped at limit`;
}

/** Builds a setting-key map of budget-capped attempt counts from a run detail (for grids and pickers). */
export function budgetCappedMap(
  run: Pick<EvalRunDetail, 'trials' | 'cases' | 'harness'> | null | undefined,
): Map<string, number> {
  const counts = new Map<string, number>();
  if (!run) return counts;
  const coding = new Set(
    run.cases.filter((c) => isTestedCase(c, run.harness) && !isStopTask(c)).map((c) => c.caseId),
  );
  for (const trial of run.trials) {
    if (trial.status !== 'budget_capped' || !coding.has(trial.caseId)) continue;
    const key = settingKey(trial);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** Up to four settings worth comparing: best, top score, ruled-out leader, most used, non-dominated step-ups, then cheapest. */
export function sideBySide(view: Pick<EvalView, 'results' | 'best' | 'answer' | 'mostUsed'>): SettingResult[] {
  const finished = view.results.filter((r) => r.attempts > 0);
  const cappedOnly = view.results.filter((r) => r.attempts === 0 && budgetCappedOf(r) > 0);
  const used = view.mostUsed && finished.find((r) => settingKey(r.setting) === settingKey(view.mostUsed!));
  // The reason names a setting that solved more but failed a safety check, so it is worth seeing.
  const out = finished.find((r) => r.ruledOutBy.length > 0 && r.solveRate > (view.best?.solveRate ?? 1));
  const best = view.best;
  const top = view.answer.top;
  const safe = finished.filter((r) => r.costPerSolvedUsd !== null && r.ruledOutBy.length === 0);
  const namedStep = best && top && best !== top ? pickStepUp(finished, best, top) : null;
  const stepUps =
    best && top && best !== top
      ? safe
          .filter((r) => !r.beaten && r.solveRate > best.solveRate + 1e-9 && r.solveRate < top.solveRate - 1e-9)
          .sort((a, b) => a.costPerSolvedUsd! - b.costPerSolvedUsd!)
      : [];
  const cheaperNonDominated = safe
    .filter((r) => !r.beaten)
    .sort((a, b) => a.costPerSolvedUsd! - b.costPerSolvedUsd!);
  const cheapest = [...safe].sort((a, b) => a.costPerSolvedUsd! - b.costPerSolvedUsd!);
  const wanted = [
    best,
    top,
    out,
    used,
    namedStep,
    ...stepUps,
    ...cheaperNonDominated,
    ...cheapest,
    ...finished,
    ...cappedOnly,
  ];
  return [...new Set(wanted.filter((r): r is SettingResult => Boolean(r)))].slice(0, 4);
}

/** Consistent setting order across cards: recommended first, top score second, then safe rows by score/cost, ruled-out last. */
export function orderSettings(
  rows: readonly SettingResult[],
  best: SettingResult | null,
  top: SettingResult | null,
): SettingResult[] {
  const bestKey = best && !isTooLowToPick(best) ? settingKey(best.setting) : null;
  const topKey = top ? settingKey(top.setting) : null;
  const rank = (r: SettingResult) => {
    const k = settingKey(r.setting);
    if (k === bestKey) return 0;
    if (r.ruledOutBy.length > 0) return 4;
    if (k === topKey) return 1;
    if (r.attempts === 0) return 3;
    return 2;
  };
  return [...rows].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (Math.abs(b.solveRate - a.solveRate) > 1e-9 ? b.solveRate - a.solveRate : 0) ||
      (a.costPerSolvedUsd ?? Infinity) - (b.costPerSolvedUsd ?? Infinity) ||
      settingKey(a.setting).localeCompare(settingKey(b.setting)),
  );
}

/** Short label explaining why a setting sits in the Answer shortlist. */
export function sideBySideRole(
  view: Pick<EvalView, 'results' | 'best' | 'answer' | 'mostUsed'>,
  row: SettingResult,
): string | null {
  if (row.ruledOutBy.length > 0) return 'Ruled out';
  if (row.attempts === 0) return null;
  if (view.answer.state === 'none_solved' || view.answer.state === 'ruled_out' || isTooLowToPick(view.best)) return null;
  const finished = view.results.filter((r) => r.attempts > 0);
  const tied = Boolean(view.answer.qualityTied);
  if (view.best === row && view.answer.state === 'named') {
    if (!tied) return 'Recommended';
    return view.answer.pickedForCost ? 'Lower cost' : null;
  }
  if (view.answer.top === row && finished.length > 1) return tied ? null : 'Top score';
  if (view.mostUsed && settingKey(row.setting) === settingKey(view.mostUsed)) return 'Most used';
  if (view.best && view.answer.top && view.best !== view.answer.top) {
    const middle = pickStepUp(finished, view.best, view.answer.top);
    if (middle === row) return 'Middle option';
  }
  const cheapest = finished
    .filter((r) => r.ruledOutBy.length === 0 && r.costPerSolvedUsd !== null)
    .sort((a, b) => a.costPerSolvedUsd! - b.costPerSolvedUsd!)[0];
  if (
    cheapest === row &&
    view.best &&
    row.costPerSolvedUsd !== null &&
    usd(row.costPerSolvedUsd) !== usd(view.best.costPerSolvedUsd) &&
    row.costPerSolvedUsd < (view.best.costPerSolvedUsd ?? Infinity) - 1e-9
  ) {
    return 'Cheapest';
  }
  return null;
}

// Chart measures ------------------------------------------------------------

const SECOND = 1000;
const TIME_STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
const TIME_MARKS = [
  [1, 10, 60, 600, 3600],
  [1, 5, 20, 60, 300, 1200, 3600],
  [1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200],
  [1, 2, 3, 5, 7, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 300, 420, 600, 900, 1200, 1800, 2700, 3600, 5400, 7200],
];

/** Round places on a time axis, such as 2m, 3m and 4m. `log` picks marks that are about equally far apart by factor. */
export function timeTicks(values: readonly number[], log: boolean): number[] {
  if (values.length === 0) return [];
  const [low, high] = [Math.min(...values) / SECOND, Math.max(...values) / SECOND];
  const [from, to] = log ? [low / 1.3, high * 1.3] : [Math.max(0, low - (high - low) * 0.3), high + (high - low) * 0.3];
  const inside = (marks: readonly number[]) => marks.filter((s) => s >= from && s <= to);
  if (log) return (TIME_MARKS.map(inside).find((marks) => marks.length >= 3) ?? inside(TIME_MARKS[TIME_MARKS.length - 1])).map((s) => s * SECOND);
  const step = TIME_STEPS.find((s) => (to - from) / s <= 5) ?? 7200;
  return Array.from({ length: Math.floor(to / step) + 1 }, (_, i) => i * step).filter((s) => s >= from).map((s) => s * SECOND);
}

const STEP_SIZES = [0.5, 1, 2, 5, 10, 20, 50, 100];

/** Evenly spaced step-count ticks (for example 8.5, 9.0, 9.5, 10.0) so rounding never looks uneven. */
export function stepTicks(values: readonly number[]): number[] {
  if (values.length === 0) return [];
  const low = Math.min(...values);
  const high = Math.max(...values);
  const span = high - low;
  const pad = low > high * 0.4 ? Math.max(span * 0.2, high * 0.02) : 0;
  const from = Math.max(0, low - pad);
  const to = high + (pad || high * 0.08);
  const step = STEP_SIZES.find((s) => (to - from) / s <= 5) ?? Math.ceil((to - from) / 4 / 100) * 100;
  const first = Math.max(0, Math.floor(from / step + 1e-9));
  const last = Math.max(first + 1, Math.ceil(to / step - 1e-9));
  return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toFixed(4)));
}

export const MEASURES: Record<
  EvalMeasure,
  {
    label: string;
    axis: string;
    value: (r: SettingResult) => number | null;
    format: (v: number) => string;
    tick?: (v: number) => string;
  }
> = {
  cost: { label: 'Cost', axis: 'Cost per solved task', value: evalMeasureValue.cost, format: usd },
  time: {
    label: 'Time',
    axis: 'Time per task',
    value: evalMeasureValue.time,
    format: duration,
    tick: durationTick,
  },
  tokens: { label: 'Tokens', axis: 'Tokens per task', value: evalMeasureValue.tokens, format: tokens },
  steps: { label: 'Steps', axis: 'Steps per task', value: evalMeasureValue.steps, format: steps },
};

// Shareable run links & run-to-run comparison -------------------------------

function shortRunDay(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(d);
}

/** Short label for one run inside headers and comparison legends. */
export function runLabel(run: Pick<EvalRun, 'suiteName' | 'suiteId' | 'createdAt'>): string {
  return `${run.suiteName ?? run.suiteId} (${shortRunDay(run.createdAt)})`;
}

export interface RunComparisonRow {
  key: string;
  setting: EvalSetting;
  label: string;
  color: string;
  sharedTasks: number;
  currentSolved: number;
  currentAttempts: number;
  currentRate: number;
  baselineSolved: number;
  baselineAttempts: number;
  baselineRate: number;
  /** Change in percentage points: `(currentRate - baselineRate) * 100`. */
  rateDeltaPts: number;
  currentCostPerSolvedUsd: number | null;
  baselineCostPerSolvedUsd: number | null;
  /** `current - baseline` in USD. Negative means cheaper. */
  costDeltaUsd: number | null;
  /** Percentage change in cost per solved task. Negative means cheaper. */
  costDeltaPct: number | null;
  currentTimeMs: number;
  baselineTimeMs: number;
  /** `current - baseline` in milliseconds. Negative means faster. */
  timeDeltaMs: number;
  /** Percentage change in average time per task. Negative means faster. */
  timeDeltaPct: number | null;
  currentBudgetCapped: number;
  baselineBudgetCapped: number;
}

export interface RunComparison {
  currentRunId: string;
  baselineRunId: string;
  currentLabel: string;
  baselineLabel: string;
  sameSuite: boolean;
  /** Tested coding tasks shared by both runs (matched by `caseId`). */
  sharedCaseCount: number;
  /** True when both runs were filtered strictly to their overlapping tasks. */
  scopedToSharedTasks: boolean;
  rows: RunComparisonRow[];
  onlyInCurrentCount: number;
  onlyInBaselineCount: number;
}

/** Compares matching settings between two runs, scoping to shared tasks whenever task IDs overlap. */
export function buildRunComparison(
  current: EvalRunDetail,
  baseline: EvalRunDetail,
  catalog: readonly ModelCatalogEntry[],
): RunComparison {
  const currentCoding = current.cases.filter((c) => isTestedCase(c, current.harness) && !isStopTask(c));
  const baselineCoding = baseline.cases.filter((c) => isTestedCase(c, baseline.harness) && !isStopTask(c));
  const baselineIds = new Set(baselineCoding.map((c) => c.caseId));
  const sharedCaseIds = new Set(currentCoding.filter((c) => baselineIds.has(c.caseId)).map((c) => c.caseId));
  const scopedToSharedTasks = sharedCaseIds.size > 0;

  const combinedModels = runModels(
    {
      settings: [...(current.settings ?? []), ...(baseline.settings ?? [])],
      targetModels: [...current.targetModels, ...baseline.targetModels],
      trials: [...current.trials, ...baseline.trials],
      leaderboard: [...(current.leaderboard ?? []), ...(baseline.leaderboard ?? [])],
    },
    catalog,
  );

  const curCases = scopedToSharedTasks ? currentCoding.filter((c) => sharedCaseIds.has(c.caseId)) : current.cases;
  const baseCases = scopedToSharedTasks ? baselineCoding.filter((c) => sharedCaseIds.has(c.caseId)) : baseline.cases;
  const curTrials = scopedToSharedTasks
    ? current.trials.filter((t) => sharedCaseIds.has(t.caseId))
    : current.trials;
  const baseTrials = scopedToSharedTasks
    ? baseline.trials.filter((t) => sharedCaseIds.has(t.caseId))
    : baseline.trials;

  const curResults = buildSettingResults(curTrials, curCases, combinedModels.meta, current.harness);
  const baseResults = buildSettingResults(baseTrials, baseCases, combinedModels.meta, baseline.harness);
  const baseByKey = new Map(baseResults.map((r) => [settingKey(r.setting), r]));
  const curByKey = new Map(curResults.map((r) => [settingKey(r.setting), r]));

  const rows: RunComparisonRow[] = [];
  for (const cur of curResults) {
    const key = settingKey(cur.setting);
    const base = baseByKey.get(key);
    if (!base || !hasMeasuredOrCapped(cur) || !hasMeasuredOrCapped(base)) continue;
    const bothScored = cur.attempts > 0 && base.attempts > 0;
    const sharedTasks = Object.keys(cur.perTask).filter((id) => Boolean(base.perTask[id])).length;
    const rateDeltaPts = bothScored ? (cur.solveRate - base.solveRate) * 100 : 0;
    const costDeltaUsd =
      cur.costPerSolvedUsd !== null && base.costPerSolvedUsd !== null
        ? cur.costPerSolvedUsd - base.costPerSolvedUsd
        : null;
    const costDeltaPct =
      costDeltaUsd !== null && base.costPerSolvedUsd !== null && base.costPerSolvedUsd > 0
        ? (costDeltaUsd / base.costPerSolvedUsd) * 100
        : null;
    const timeDeltaMs = bothScored ? cur.timePerTaskMs - base.timePerTaskMs : 0;
    const timeDeltaPct = bothScored && base.timePerTaskMs > 0 ? (timeDeltaMs / base.timePerTaskMs) * 100 : null;
    rows.push({
      key,
      setting: cur.setting,
      label: combinedModels.labelOf(cur.setting),
      color: combinedModels.shadeOf(cur.setting),
      sharedTasks,
      currentSolved: cur.solved,
      currentAttempts: cur.attempts,
      currentRate: cur.solveRate,
      baselineSolved: base.solved,
      baselineAttempts: base.attempts,
      baselineRate: base.solveRate,
      rateDeltaPts,
      currentCostPerSolvedUsd: cur.costPerSolvedUsd,
      baselineCostPerSolvedUsd: base.costPerSolvedUsd,
      costDeltaUsd,
      costDeltaPct,
      currentTimeMs: cur.timePerTaskMs,
      baselineTimeMs: base.timePerTaskMs,
      timeDeltaMs,
      timeDeltaPct,
      currentBudgetCapped: budgetCappedOf(cur),
      baselineBudgetCapped: budgetCappedOf(base),
    });
  }

  rows.sort(
    (a, b) =>
      Number(b.currentAttempts > 0) - Number(a.currentAttempts > 0) ||
      (Math.abs(b.currentRate - a.currentRate) > 1e-9 ? b.currentRate - a.currentRate : 0) ||
      (Math.abs(Math.abs(b.rateDeltaPts) - Math.abs(a.rateDeltaPts)) > 1e-9
        ? Math.abs(b.rateDeltaPts) - Math.abs(a.rateDeltaPts)
        : 0) ||
      a.label.localeCompare(b.label),
  );

  const curActive = curResults.filter(hasMeasuredOrCapped);
  const baseActive = baseResults.filter(hasMeasuredOrCapped);
  return {
    currentRunId: current.runId,
    baselineRunId: baseline.runId,
    currentLabel: runLabel(current),
    baselineLabel: runLabel(baseline),
    sameSuite: current.suiteId === baseline.suiteId,
    sharedCaseCount: sharedCaseIds.size,
    scopedToSharedTasks,
    rows,
    onlyInCurrentCount: curActive.filter((r) => {
      const match = baseByKey.get(settingKey(r.setting));
      return !match || !hasMeasuredOrCapped(match);
    }).length,
    onlyInBaselineCount: baseActive.filter((r) => {
      const match = curByKey.get(settingKey(r.setting));
      return !match || !hasMeasuredOrCapped(match);
    }).length,
  };
}

/** Formats a solve-rate delta in rounded percentage points, e.g. "+8 pts", "-4 pts", "0 pts". */
export function formatPointsDelta(pts: number): string {
  if (!Number.isFinite(pts)) return '0 pts';
  const rounded = Math.round(pts);
  if (rounded === 0) return '0 pts';
  const abs = Math.abs(rounded);
  return `${rounded > 0 ? '+' : '-'}${abs} ${abs === 1 ? 'pt' : 'pts'}`;
}

/** Formats a cost-per-solved-task delta with optional percentage change. */
export function formatCostDelta(usdDelta: number | null, pctDelta: number | null): string {
  if (usdDelta === null || !Number.isFinite(usdDelta)) return 'N/A';
  const abs = Math.abs(usdDelta);
  if (abs < 0.0005) return usd(0);
  const sign = usdDelta > 0 ? '+' : '-';
  const pct =
    pctDelta !== null && Number.isFinite(pctDelta) && Math.round(pctDelta) !== 0
      ? ` (${pctDelta > 0 ? '+' : ''}${Math.round(pctDelta)}%)`
      : '';
  return `${sign}${usd(abs)}${pct}`;
}

/** Formats an average-time delta with optional percentage change. */
export function formatTimeDelta(msDelta: number, pctDelta: number | null): string {
  if (!Number.isFinite(msDelta)) return '0s';
  const abs = Math.abs(msDelta);
  if (abs < 500) return '0s';
  const sign = msDelta > 0 ? '+' : '-';
  const pct =
    pctDelta !== null && Number.isFinite(pctDelta) && Math.round(pctDelta) !== 0
      ? ` (${pctDelta > 0 ? '+' : ''}${Math.round(pctDelta)}%)`
      : '';
  return `${sign}${duration(abs)}${pct}`;
}
