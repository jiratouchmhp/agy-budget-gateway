/**
 * Ranks model + effort settings from finished evaluation attempts.
 * Pure functions, no randomness: the same attempts always give the same answer.
 */

import {
  EVAL_EFFORTS,
  EVAL_EFFORT_LABELS,
  EVAL_JOB_TYPES,
  EVAL_JOB_TYPE_LABELS,
  EVAL_STOPPED_ERROR_CODES,
  computeWilsonCi95,
  jobTypeFromCategory,
  settingKey,
  type EvalCase,
  type EvalJobType,
  type EvalRun,
  type EvalSetting,
  type EvalTeamDefault,
  type EvalTrial,
} from './evals.js';

/** A winner needs this many tasks that every setting finished. */
export const RANKING_MIN_SHARED_TASKS = 8;
/** A winner needs this many finished attempts for every setting. */
export const RANKING_MIN_ATTEMPTS = 24;
/** Best value may trail the top score by at most this much. */
export const RANKING_MAX_SCORE_GAP = 0.15;

const SIGNIFICANCE = 0.05;
const MAX_EXACT_TASKS = 16;
const EPS = 1e-9;

export interface SettingTaskResult {
  attempts: number;
  solved: number;
  /** Attempt number -> solved. Used to compare settings on the same attempts only. */
  outcomes: Record<number, boolean>;
}

export interface SettingResult {
  setting: EvalSetting;
  displayName: string;
  provider: string;
  /** Tasks with at least one finished attempt. */
  tasks: number;
  attempts: number;
  solved: number;
  /** 0..1 */
  solveRate: number;
  /** 95% Wilson interval, 0..1. The UI calls it "likely range". */
  range: [number, number];
  costPerTaskUsd: number;
  costPerSolvedUsd: number | null;
  timePerTaskMs: number;
  tokensPerTask: number;
  stepsPerTask: number;
  /** Attempts that used code, packages or paths that do not exist. */
  inventedCount: number;
  /** Attempts stopped by the time or spend limit. */
  stoppedCount: number;
  /** True when another setting is at least as good on score and cost, and better on one. */
  beaten: boolean;
  perTask: Record<string, SettingTaskResult>;
}

export interface SettingMeta {
  displayName: string;
  provider: string;
}

export type Comparison = 'better' | 'worse' | 'too_close';

export interface EffortStep {
  from: SettingResult;
  to: SettingResult;
  /** Change in solve rate, -1..1. */
  solvedDelta: number;
  costDeltaUsd: number;
  /** Null when the lower effort cost nothing. */
  costRatio: number | null;
  verdict: 'worth_it' | 'no_clear_gain' | 'worse';
}

export interface JobPick {
  jobType: EvalJobType;
  label: string;
  pick: SettingResult | null;
  solved: number;
  attempts: number;
  /** Average cost of one attempt at this job type by the picked setting. */
  costUsd: number;
  /** True when no setting solved every attempt, so this is only the best one available. */
  bestAvailable: boolean;
}

export interface EvalAnswer {
  state: 'winner' | 'not_enough' | 'none_solved';
  headline: string;
  sentence: string;
}

/** Cost and time of one setting on tasks without tests. Says nothing about quality. */
export interface UntestedResult {
  setting: EvalSetting;
  displayName: string;
  provider: string;
  attempts: number;
  /** Attempts that gave an answer. Nobody checked if it was right. */
  answered: number;
  costPerTaskUsd: number;
  timePerTaskMs: number;
}

type Harness = EvalRun['harness'];

/**
 * True when tests decide if the task is solved. A past prompt has none, so it can show cost and time only.
 * Runs from before the test runner keep the scores they were given.
 */
export function isTestedCase(
  evalCase: {
    hiddenTestCount?: number;
    hiddenTests?: readonly unknown[];
    testCode?: string | null;
  },
  harness: Harness = 'agy',
): boolean {
  return (
    harness === 'builtin' ||
    (evalCase.hiddenTestCount ?? 0) > 0 ||
    (evalCase.hiddenTests?.length ?? 0) > 0 ||
    Boolean(evalCase.testCode?.trim())
  );
}

function untestedIds(cases: readonly EvalCase[], harness?: Harness): Set<string> {
  return new Set(cases.filter((c) => !isTestedCase(c, harness)).map((c) => c.caseId));
}

/** An attempt counts only when it ran to a result on the model that was asked for. */
export function isScoredTrial(trial: EvalTrial): boolean {
  return (trial.status === 'passed' || trial.status === 'failed') && !trial.wasDowngraded;
}

function positive(n: number | null | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}

function average(sum: number, count: number): number {
  return count > 0 ? sum / count : 0;
}

/**
 * One row per setting that appears in `trials`, best score first. Tasks without tests are left out.
 * `meta` is keyed by model ID.
 */
export function buildSettingResults(
  trials: readonly EvalTrial[],
  cases: readonly EvalCase[],
  meta: ReadonlyMap<string, SettingMeta>,
  harness?: Harness,
): SettingResult[] {
  const untested = untestedIds(cases, harness);
  const caseOrder = new Map(cases.map((c, i) => [c.caseId, i]));
  const ordered = [...trials].sort(
    (a, b) =>
      (caseOrder.get(a.caseId) ?? cases.length) - (caseOrder.get(b.caseId) ?? cases.length) ||
      a.attempt - b.attempt,
  );

  const groups = new Map<string, { setting: EvalSetting; trials: EvalTrial[] }>();
  for (const trial of ordered) {
    const setting: EvalSetting = { modelId: trial.modelId, effort: trial.effort };
    const key = settingKey(setting);
    const group = groups.get(key) ?? { setting, trials: [] };
    if (isScoredTrial(trial) && !untested.has(trial.caseId)) group.trials.push(trial);
    groups.set(key, group);
  }

  const results: SettingResult[] = [];
  for (const { setting, trials: scored } of groups.values()) {
    const perTask: Record<string, SettingTaskResult> = {};
    let solved = 0;
    let cost = 0;
    let time = 0;
    let tokens = 0;
    let steps = 0;
    let inventedCount = 0;
    let stoppedCount = 0;

    for (const t of scored) {
      const passed = t.status === 'passed';
      const task = (perTask[t.caseId] ??= { attempts: 0, solved: 0, outcomes: {} });
      task.attempts += 1;
      task.outcomes[t.attempt] = passed;
      if (passed) {
        task.solved += 1;
        solved += 1;
      }
      cost += positive(t.costUsd);
      time += positive(t.latencyMs);
      tokens += positive(t.inputTokens) + positive(t.outputTokens) + positive(t.thinkingTokens);
      steps += positive(t.stepsCount) || positive(t.turnsCount);
      if (t.hallucinationCount > 0 || t.hallucinations.length > 0) inventedCount += 1;
      if (
        t.errorCode &&
        (EVAL_STOPPED_ERROR_CODES as readonly string[]).includes(t.errorCode.toLowerCase())
      ) {
        stoppedCount += 1;
      }
    }

    const attempts = scored.length;
    const info = meta.get(setting.modelId);
    results.push({
      setting,
      displayName: info?.displayName || setting.modelId,
      provider: info?.provider || 'unknown',
      tasks: Object.keys(perTask).length,
      attempts,
      solved,
      solveRate: average(solved, attempts),
      range: computeWilsonCi95(solved, attempts),
      costPerTaskUsd: average(cost, attempts),
      costPerSolvedUsd: solved > 0 ? cost / solved : null,
      timePerTaskMs: average(time, attempts),
      tokensPerTask: average(tokens, attempts),
      stepsPerTask: average(steps, attempts),
      inventedCount,
      stoppedCount,
      beaten: false,
      perTask,
    });
  }

  const frontier = new Set(tradeoffFrontier(results));
  for (const r of results) {
    r.beaten = r.attempts > 0 && !frontier.has(settingKey(r.setting));
  }
  return results.sort(byScore);
}

/** Cost and time on the tasks without tests, cheapest first. */
export function buildUntestedResults(
  trials: readonly EvalTrial[],
  cases: readonly EvalCase[],
  meta: ReadonlyMap<string, SettingMeta>,
  harness?: Harness,
): UntestedResult[] {
  const untested = untestedIds(cases, harness);
  const groups = new Map<string, EvalTrial[]>();
  for (const t of trials) {
    if (!untested.has(t.caseId) || !isScoredTrial(t)) continue;
    const key = settingKey(t);
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  return [...groups.values()]
    .map((own) => {
      const { modelId, effort } = own[0];
      const info = meta.get(modelId);
      return {
        setting: { modelId, effort },
        displayName: info?.displayName || modelId,
        provider: info?.provider || 'unknown',
        attempts: own.length,
        answered: own.filter((t) => t.status === 'passed' || t.finalOutputText?.trim() || t.finalDiff?.trim()).length,
        costPerTaskUsd: average(own.reduce((sum, t) => sum + positive(t.costUsd), 0), own.length),
        timePerTaskMs: average(own.reduce((sum, t) => sum + positive(t.latencyMs), 0), own.length),
      };
    })
    .sort((a, b) => a.costPerTaskUsd - b.costPerTaskUsd || settingKey(a.setting).localeCompare(settingKey(b.setting)));
}

function byScore(a: SettingResult, b: SettingResult): number {
  if ((a.attempts > 0) !== (b.attempts > 0)) return a.attempts > 0 ? -1 : 1;
  return (
    b.solveRate - a.solveRate ||
    a.costPerTaskUsd - b.costPerTaskUsd ||
    a.timePerTaskMs - b.timePerTaskMs ||
    settingKey(a.setting).localeCompare(settingKey(b.setting))
  );
}

function byCost(a: SettingResult, b: SettingResult): number {
  return a.costPerTaskUsd - b.costPerTaskUsd || byScore(a, b);
}

/** Per-task mean score difference (a - b) over the attempts both settings finished. */
function pairedTaskDifferences(a: SettingResult, b: SettingResult): number[] {
  const diffs: number[] = [];
  for (const [caseId, taskA] of Object.entries(a.perTask)) {
    const taskB = b.perTask[caseId];
    if (!taskB) continue;
    let pairs = 0;
    let sum = 0;
    for (const [attempt, solvedA] of Object.entries(taskA.outcomes)) {
      const solvedB = taskB.outcomes[Number(attempt)];
      if (solvedB === undefined) continue;
      pairs += 1;
      sum += Number(solvedA) - Number(solvedB);
    }
    if (pairs > 0) diffs.push(sum / pairs);
  }
  return diffs;
}

/** Two-sided p-value for "the two settings are equally good", by flipping the sign of each task. */
function signFlipPValue(diffs: readonly number[]): number {
  const nonZero = diffs.map(Math.abs).filter((d) => d > EPS);
  const k = nonZero.length;
  if (k === 0) return 1;
  const observed = Math.abs(diffs.reduce((sum, d) => sum + d, 0));

  if (k > MAX_EXACT_TASKS) {
    const sd = Math.sqrt(nonZero.reduce((sum, d) => sum + d * d, 0));
    return twoSidedNormalP(observed / sd);
  }

  const total = 2 ** k;
  let extreme = 0;
  // Gray code order: each step flips one sign, so the sum updates in constant time.
  const sign = new Array<number>(k).fill(1);
  let sum = nonZero.reduce((acc, d) => acc + d, 0);
  for (let i = 1; ; i += 1) {
    if (Math.abs(sum) >= observed - 1e-7) extreme += 1;
    if (i === total) break;
    const bit = 31 - Math.clz32(i & -i);
    sign[bit] = -sign[bit];
    sum += 2 * sign[bit] * nonZero[bit];
  }
  return extreme / total;
}

/** Abramowitz-Stegun 7.1.26, accurate to 1.5e-7. */
function twoSidedNormalP(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    t *
    (0.254829592 +
      t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return Math.min(1, Math.max(0, poly * Math.exp(-x * x)));
}

/** Is `a` clearly better or worse than `b`, or is the gap small enough to be luck? */
export function compareSettings(a: SettingResult, b: SettingResult): Comparison {
  const diffs = pairedTaskDifferences(a, b);
  if (signFlipPValue(diffs) >= SIGNIFICANCE) return 'too_close';
  return diffs.reduce((sum, d) => sum + d, 0) > 0 ? 'better' : 'worse';
}

/** Highest solve rate. Ties go to the cheaper, then the faster setting. Null when nothing was solved. */
export function pickTopScore(results: readonly SettingResult[]): SettingResult | null {
  return [...results].filter((r) => r.solved > 0).sort(byScore)[0] ?? null;
}

function sharedTaskCount(results: readonly SettingResult[]): number {
  if (results.length === 0) return 0;
  const [first, ...rest] = results;
  return Object.entries(first.perTask).filter(([caseId, task]) =>
    Object.keys(task.outcomes).some((attempt) =>
      rest.every((r) => r.perTask[caseId]?.outcomes[Number(attempt)] !== undefined),
    ),
  ).length;
}

function hasEnoughResults(results: readonly SettingResult[]): boolean {
  return (
    results.length > 0 &&
    sharedTaskCount(results) >= RANKING_MIN_SHARED_TASKS &&
    results.every((r) => r.attempts >= RANKING_MIN_ATTEMPTS)
  );
}

function allSameRate(results: readonly SettingResult[]): boolean {
  return results.every((r) => Math.abs(r.solveRate - results[0].solveRate) < EPS);
}

/** The cheapest setting whose score is close to the top score. Null when the run can't support a pick. */
export function pickBestValue(results: readonly SettingResult[]): SettingResult | null {
  const top = pickTopScore(results);
  if (!top || !hasEnoughResults(results) || allSameRate(results)) return null;
  return (
    results
      .filter(
        (r) =>
          r === top ||
          (top.solveRate - r.solveRate <= RANKING_MAX_SCORE_GAP + EPS &&
            compareSettings(r, top) !== 'worse'),
      )
      .sort(byCost)[0] ?? null
  );
}

/** Compares each effort level of one model with the next one up. */
export function effortSteps(results: readonly SettingResult[], modelId: string): EffortStep[] {
  const levels = results
    .filter((r) => r.setting.modelId === modelId && r.attempts > 0)
    .sort((a, b) => EVAL_EFFORTS.indexOf(a.setting.effort) - EVAL_EFFORTS.indexOf(b.setting.effort));

  return levels.slice(1).map((to, i) => {
    const from = levels[i];
    const comparison = compareSettings(to, from);
    return {
      from,
      to,
      solvedDelta: to.solveRate - from.solveRate,
      costDeltaUsd: to.costPerTaskUsd - from.costPerTaskUsd,
      costRatio: from.costPerTaskUsd > 0 ? to.costPerTaskUsd / from.costPerTaskUsd : null,
      verdict:
        comparison === 'better' ? 'worth_it' : comparison === 'worse' ? 'worse' : 'no_clear_gain',
    };
  });
}

/** For each kind of work in the run, the cheapest setting that solved every attempt. */
export function cheapestPerJob(
  results: readonly SettingResult[],
  trials: readonly EvalTrial[],
  cases: readonly EvalCase[],
  harness?: Harness,
): JobPick[] {
  const tested = cases.filter((c) => isTestedCase(c, harness));
  const jobByCase = new Map(tested.map((c) => [c.caseId, c.jobType ?? jobTypeFromCategory(c.category)]));
  const scored = trials.filter(isScoredTrial);

  return EVAL_JOB_TYPES.filter((job) => [...jobByCase.values()].includes(job)).map((jobType) => {
    const label = EVAL_JOB_TYPE_LABELS[jobType];
    const rows = results
      .map((result) => {
        const own = scored.filter(
          (t) =>
            jobByCase.get(t.caseId) === jobType &&
            t.modelId === result.setting.modelId &&
            t.effort === result.setting.effort,
        );
        return {
          result,
          attempts: own.length,
          solved: own.filter((t) => t.status === 'passed').length,
          costUsd: average(
            own.reduce((sum, t) => sum + positive(t.costUsd), 0),
            own.length,
          ),
        };
      })
      .filter((r) => r.attempts >= 2);

    const cheaper = (a: (typeof rows)[number], b: (typeof rows)[number]) =>
      a.costUsd - b.costUsd || byScore(a.result, b.result);
    const complete = rows.filter((r) => r.solved === r.attempts).sort(cheaper)[0];
    const best =
      complete ??
      rows.filter((r) => r.solved > 0).sort((a, b) => b.solved - a.solved || cheaper(a, b))[0];

    if (!best) {
      return {
        jobType,
        label,
        pick: null,
        solved: 0,
        attempts: Math.max(0, ...rows.map((r) => r.attempts)),
        costUsd: 0,
        bestAvailable: false,
      };
    }
    return {
      jobType,
      label,
      pick: best.result,
      solved: best.solved,
      attempts: best.attempts,
      costUsd: best.costUsd,
      bestAvailable: !complete,
    };
  });
}

/** Keys of the settings that no other setting beats on score and cost, cheapest first. */
export function tradeoffFrontier(results: readonly SettingResult[]): string[] {
  const finished = results.filter((r) => r.attempts > 0);
  return finished
    .filter(
      (r) =>
        !finished.some(
          (o) =>
            o !== r &&
            o.solveRate >= r.solveRate - EPS &&
            o.costPerTaskUsd <= r.costPerTaskUsd + EPS &&
            (o.solveRate > r.solveRate + EPS || o.costPerTaskUsd < r.costPerTaskUsd - EPS),
        ),
    )
    .sort(byCost)
    .map((r) => settingKey(r.setting));
}

/** "Gemini 4 Hydrogen at Medium effort", or just the model name when it has no effort levels. */
export function settingLabel(displayName: string, effort: EvalSetting['effort']): string {
  return effort === 'default' ? displayName : `${displayName} at ${EVAL_EFFORT_LABELS[effort]} effort`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function timesText(ratio: number): string {
  return ratio >= 3 ? `about ${Math.round(ratio)} times` : `${ratio.toFixed(1)} times`;
}

/** The headline and one or two plain sentences for the answer card. */
export function answerText(
  results: readonly SettingResult[],
  teamDefault?: Pick<EvalTeamDefault, 'modelId' | 'effort'> | null,
): EvalAnswer {
  const finished = results.filter((r) => r.attempts > 0);

  if (finished.length > 0 && finished.every((r) => r.solved === 0)) {
    return {
      state: 'none_solved',
      headline: 'No setting solved a task',
      sentence: 'Open a few attempts to see what went wrong before you compare settings.',
    };
  }

  const best = pickBestValue(results);
  const top = pickTopScore(results);
  if (!best || !top) {
    if (finished.length === 0) {
      return {
        state: 'not_enough',
        headline: 'No results yet',
        sentence: 'Results appear here as attempts finish.',
      };
    }
    if (results.length === 1) {
      return {
        state: 'not_enough',
        headline: 'Only one setting was tested',
        sentence: 'Add another model or effort level to compare.',
      };
    }
    if (top && hasEnoughResults(results)) {
      return {
        state: 'not_enough',
        headline: 'Every setting scored the same',
        sentence: `${settingLabel(top.displayName, top.setting.effort)} was the cheapest. Harder tasks would show a difference.`,
      };
    }
    const tasks = sharedTaskCount(results);
    const attempts = Math.min(...results.map((r) => r.attempts));
    return {
      state: 'not_enough',
      headline: 'Not enough results to pick a winner',
      sentence: `A winner needs ${RANKING_MIN_SHARED_TASKS} shared tasks and ${RANKING_MIN_ATTEMPTS} finished attempts per setting. This run has ${plural(tasks, 'shared task')} and as few as ${plural(attempts, 'attempt')}.`,
    };
  }

  const sentences: string[] = [];
  const team = teamDefault
    ? finished.find((r) => settingKey(r.setting) === settingKey(teamDefault))
    : undefined;
  if (team === best) {
    sentences.push('Your organization used this most in the last 30 days.');
  } else if (team && team.costPerTaskUsd > 0) {
    const change = Math.round((best.costPerTaskUsd / team.costPerTaskUsd - 1) * 100);
    const teamLabel = settingLabel(team.displayName, team.setting.effort);
    if (change !== 0) {
      sentences.push(
        `It costs ${Math.abs(change)}% ${change < 0 ? 'less' : 'more'} per task than ${teamLabel}, which your organization used most in the last 30 days.`,
      );
    }
  }

  if (top === best) {
    sentences.push(`It solved ${Math.round(best.solveRate * 100)}% of attempts, and no setting scored higher.`);
  } else {
    const topLabel = settingLabel(top.displayName, top.setting.effort);
    const gap =
      top.attempts === best.attempts
        ? `solved ${top.solved - best.solved} more of ${top.attempts} attempts`
        : `solved ${Math.round(top.solveRate * 100)}% against ${Math.round(best.solveRate * 100)}%`;
    const price =
      best.costPerTaskUsd > 0
        ? `, at ${timesText(top.costPerTaskUsd / best.costPerTaskUsd)} the cost`
        : '';
    sentences.push(`${topLabel} ${gap}, too close to call${price}.`);
  }

  return {
    state: 'winner',
    headline: settingLabel(best.displayName, best.setting.effort),
    sentence: sentences.join(' '),
  };
}
