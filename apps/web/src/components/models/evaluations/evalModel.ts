/** Turns a finished run into what the Evaluations page shows. Scores and winners come from `@agy/shared`. */
import {
  EVAL_EFFORTS,
  EVAL_EFFORT_LABELS,
  RANKING_MAX_SCORE_GAP,
  answerText,
  buildSettingResults,
  buildUntestedResults,
  cleanBaseModelDisplayName,
  compareSettings,
  isScoredTrial,
  isTestedCase,
  pickBestValue,
  pickTopScore,
  settingKey,
  type EvalAnswer,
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
import { pluralize } from '../../../utils/format';

// Numbers -------------------------------------------------------------------

/** "$0.09", "$0.053", "$82.10", "<$0.001". */
export function usd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v <= 0) return '$0.00';
  if (v < 0.001) return '<$0.001';
  if (v < 0.1) return `$${v.toFixed(3).replace(/0$/, '')}`;
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** A monthly amount without cents once it is large enough. */
export function usdRound(v: number): string {
  return v > 0 && v < 10 ? usd(v) : `$${Math.round(v).toLocaleString('en-US')}`;
}

/** "$2", "$2.50". */
export function usdShort(v: number): string {
  return Number.isInteger(v) ? `$${v.toLocaleString('en-US')}` : usd(v);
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

export const steps = (n: number): string => (n > 0 && n < 10 ? String(Number(n.toFixed(1))) : String(Math.round(n)));

export const percent = (rate: number): string => `${Math.round(rate * 100)}%`;

const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
export const inWords = (n: number): string => WORDS[n] ?? String(n);
export const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

// Names and colours ---------------------------------------------------------

/** One colour per model, in the order the run lists them. */
const MODEL_COLORS = [
  'var(--viz-1)',
  'var(--viz-2)',
  'var(--viz-3)',
  'var(--viz-4)',
  'var(--chart-orange)',
  'var(--heat-3)',
  'var(--viz-1-strong)',
  'var(--subtle)',
];

export interface RunModels {
  meta: Map<string, SettingMeta>;
  colorOf: (modelId: string) => string;
  /** Without the family name when that stays unambiguous: "Hydrogen". */
  shortOf: (modelId: string) => string;
  nameOf: (modelId: string) => string;
}

export function runModels(
  run: Pick<EvalRunDetail, 'settings' | 'targetModels' | 'trials' | 'leaderboard'>,
  catalog: readonly ModelCatalogEntry[],
): RunModels {
  const ids = [
    ...new Set([
      ...(run.settings ?? []).map((s) => s.modelId),
      ...run.targetModels,
      ...run.trials.map((t) => t.modelId),
    ]),
  ];
  const meta = new Map<string, SettingMeta>();
  for (const id of ids) {
    const known =
      catalog.find((m) => m.modelId === id) ?? run.leaderboard?.find((m) => m.modelId === id);
    meta.set(id, {
      displayName: cleanBaseModelDisplayName(known?.displayName, id),
      provider: known?.provider ?? 'unknown',
    });
  }
  const nameOf = (id: string) => meta.get(id)?.displayName ?? id;
  const strip = (name: string) => name.replace(/^(?:Gemini|Claude|GPT)[\s-]+(?:\d+(?:\.\d+)?\s+)?(?=[A-Za-z])/, '');
  const shorts = ids.map((id) => strip(nameOf(id)));
  const unique = new Set(shorts).size === shorts.length;
  return {
    meta,
    nameOf,
    shortOf: (id) => (unique ? strip(nameOf(id)) : nameOf(id)),
    colorOf: (id) => MODEL_COLORS[Math.max(0, ids.indexOf(id)) % MODEL_COLORS.length],
  };
}

/** Empty for a model without effort levels, so old runs show no effort words. */
export const effortText = (effort: EvalSetting['effort']): string =>
  effort === 'default' ? '' : EVAL_EFFORT_LABELS[effort];

export const byEffort = (a: SettingResult, b: SettingResult): number =>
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

// The answer ----------------------------------------------------------------

export interface PickCard {
  key: string;
  title: string;
  result: SettingResult;
  highlight: boolean;
}

export interface EvalView {
  models: RunModels;
  /** Tested tasks only. */
  results: SettingResult[];
  /** Cost and time on the tasks without tests. */
  untested: UntestedResult[];
  untestedTasks: number;
  answer: EvalAnswer;
  best: SettingResult | null;
  /** Any model in the run was tested at a named effort level. */
  hasEffort: boolean;
  /** Attempts that ended without a result, so they count for nobody. */
  notCounted: number;
  cards: PickCard[];
  /** Headline of the answer card. */
  headline: string;
}

export function buildEvalView(
  run: EvalRunDetail,
  catalog: readonly ModelCatalogEntry[],
  teamDefault: EvalTeamDefault | null,
): EvalView {
  const models = runModels(run, catalog);
  const results = buildSettingResults(run.trials, run.cases, models.meta, run.harness);
  const untested = buildUntestedResults(run.trials, run.cases, models.meta, run.harness);
  const testedTasks = run.cases.filter((c) => isTestedCase(c, run.harness)).length;
  const onlyUntested = testedTasks === 0 && untested.length > 0;
  const answer: EvalAnswer = onlyUntested
    ? {
        state: 'not_enough',
        headline: 'No winner',
        sentence: 'These tasks have no tests, so this run cannot say which setting is better. Compare cost and time below.',
      }
    : answerText(results, teamDefault);
  const best = answer.state === 'winner' ? pickBestValue(results) : null;
  const hasEffort = results.some((r) => r.setting.effort !== 'default');
  return {
    models,
    results,
    untested,
    untestedTasks: run.cases.length - testedTasks,
    answer,
    best,
    hasEffort,
    notCounted: run.trials.filter((t) => !isScoredTrial(t)).length,
    cards: best ? winnerCards(results, best, teamDefault) : plainCards(results),
    headline: onlyUntested
      ? 'Answered, not tested'
      : answer.state === 'not_enough'
        ? smallRunHeadline(results, hasEffort, testedTasks)
        : answer.headline,
  };
}

function winnerCards(
  results: readonly SettingResult[],
  best: SettingResult,
  teamDefault: EvalTeamDefault | null,
): PickCard[] {
  const top = pickTopScore(results) ?? best;
  const team = teamDefault
    ? results.find((r) => r.attempts > 0 && settingKey(r.setting) === settingKey(teamDefault))
    : undefined;
  const third = team
    ? { title: 'Most used in your organization', result: team }
    : {
        title: 'Fastest with a similar score',
        result: results
          .filter(
            (r) =>
              r === top ||
              (r.solved > 0 &&
                top.solveRate - r.solveRate <= RANKING_MAX_SCORE_GAP &&
                compareSettings(r, top) !== 'worse'),
          )
          .sort((a, b) => a.timePerTaskMs - b.timePerTaskMs)[0],
      };

  const cards: PickCard[] = [];
  for (const { title, result } of [
    { title: 'Best value', result: best },
    { title: 'Highest score', result: top },
    third,
  ]) {
    const same = cards.find((c) => c.result === result);
    if (same) same.title = `${same.title}, ${title.charAt(0).toLowerCase()}${title.slice(1)}`;
    else cards.push({ key: settingKey(result.setting), title, result, highlight: result === best });
  }
  return cards;
}

/** For runs that cannot name a winner: the first few settings, with plain facts about cost and time. */
function plainCards(results: readonly SettingResult[]): PickCard[] {
  const finished = results.filter((r) => r.attempts > 0);
  // Measured over the whole run. A card without the lowest number of the run gets no label.
  const cheapest = Math.min(...finished.map((r) => r.costPerTaskUsd));
  const fastest = Math.min(...finished.map((r) => r.timePerTaskMs));
  return finished.slice(0, 3).map((result) => {
    const cheap = finished.length > 1 && result.solved > 0 && result.costPerTaskUsd === cheapest;
    const fast = finished.length > 1 && result.solved > 0 && result.timePerTaskMs === fastest;
    return {
      key: settingKey(result.setting),
      title: cheap && fast ? 'Cheapest and fastest' : cheap ? 'Cheapest' : fast ? 'Fastest' : '',
      result,
      highlight: false,
    };
  });
}

function smallRunHeadline(results: readonly SettingResult[], hasEffort: boolean, tasksInRun: number): string {
  const finished = results.filter((r) => r.attempts > 0);
  if (finished.length === 0) return 'No attempt finished';
  const word = hasEffort ? 'setting' : 'model';
  const tasks = Math.max(...finished.map((r) => r.tasks));
  const everything =
    tasks < tasksInRun
      ? `the ${pluralize(tasks, 'task')} that finished, of ${tasksInRun}`
      : tasks === 1
        ? 'the task'
        : tasks === 2
          ? 'both tasks'
          : `all ${inWords(tasks)} tasks`;
  const perfect = finished.filter((r) => r.solved === r.attempts && r.tasks === tasks);
  if (perfect.length === finished.length) {
    if (finished.length === 1) return `The ${word} solved ${everything}`;
    const who = finished.length === 2 ? 'Both' : `All ${inWords(finished.length)}`;
    return `${who} ${word}s solved ${everything}`;
  }
  if (perfect.length > 0) {
    return `${capital(inWords(perfect.length))} of ${inWords(finished.length)} ${word}s solved ${everything}`;
  }
  const solved = finished.reduce((sum, r) => sum + r.solved, 0);
  const attempts = finished.reduce((sum, r) => sum + r.attempts, 0);
  return `${solved} of ${pluralize(attempts, 'attempt')} solved`;
}

// Chart measures ------------------------------------------------------------

export type Measure = 'cost' | 'time' | 'tokens' | 'steps';

const SECOND = 1000;


export const MEASURES: Record<
  Measure,
  {
    label: string;
    title: string;
    axis: string;
    less: string;
    value: (r: SettingResult) => number;
    format: (v: number) => string;
    tick?: (v: number) => string;
    scale: 'linear' | 'log';
    ticks?: readonly number[];
  }
> = {
  cost: {
    label: 'Cost',
    title: 'Score and cost',
    axis: 'Average cost per task',
    less: 'for less',
    value: (r) => r.costPerTaskUsd,
    format: usd,
    scale: 'log',
  },
  time: {
    label: 'Time',
    title: 'Score and time',
    axis: 'Average time per task',
    less: 'in less time',
    value: (r) => r.timePerTaskMs,
    format: duration,
    tick: durationTick,
    scale: 'log',
    ticks: [1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 1200, 1800, 3600].map((s) => s * SECOND),
  },
  tokens: {
    label: 'Tokens',
    title: 'Score and tokens',
    axis: 'Average tokens per task',
    less: 'with fewer tokens',
    value: (r) => r.tokensPerTask,
    format: tokens,
    scale: 'log',
  },
  steps: {
    label: 'Steps',
    title: 'Score and steps',
    axis: 'Average steps per task',
    less: 'in fewer steps',
    value: (r) => r.stepsPerTask,
    format: steps,
    scale: 'linear',
  },
};
