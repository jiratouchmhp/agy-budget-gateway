/**
 * Ranks model + effort settings from finished evaluation attempts.
 * Pure functions, no randomness: the same attempts always give the same answer.
 */

import {
  EVAL_EFFORT_LABELS,
  EVAL_GATE_CHECKS,
  EVAL_STOPPED_ERROR_CODES,
  computeWilsonCi95,
  isStopTask,
  settingKey,
  type EvalCase,
  type EvalCheckId,
  type EvalRun,
  type EvalSetting,
  type EvalTrial,
} from './evals.js';

/** With fewer tasks that every setting finished, no setting is named. */
export const RANKING_MIN_SHARED_TASKS = 8;
/** From here on the best setting is "best value so far", before it is only a first look. */
export const RANKING_SO_FAR_FROM = 20;
/** From here on it is simply the best value. */
export const RANKING_SURE_FROM = 50;
/** Best value may trail the top score by at most this much. */
export const RANKING_MAX_SCORE_GAP = 0.15;
/** Below this top solve rate, a run solved too little to recommend a setting. */
export const RANKING_MIN_SOLVE_RATE = 0.2;

const SIGNIFICANCE = 0.05;
const MAX_EXACT_TASKS = 16;
const EPS = 1e-9;

export interface SettingTaskResult {
  attempts: number;
  solved: number;
  /** Attempt number -> solved. Used to compare settings on the same attempts only. */
  outcomes: Record<number, boolean>;
}

/** The middle value, and one that only 1 in 20 attempts goes above. */
export interface Spread {
  typical: number;
  high: number;
}

/**
 * One model at one effort level. Every task counts once, however many tries it had, because tries
 * of the same task say little about other tasks. "Stop and ask" tasks are not in here.
 */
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
  /** 95% interval over tasks, 0..1. The UI calls it "likely range". */
  range: [number, number];
  /** Attempts the platform lost. They are not in `attempts`. */
  crashed: number;
  /** `solveRate` with every crashed attempt counted as not solved. */
  solveRateWithCrashes: number;
  /** Tasks solved on every planned try, out of those where every try finished. Null with one try. */
  everyTry: { solved: number; tasks: number } | null;
  costPerTaskUsd: number;
  /** All spend on finished attempts for each solved one. The number to compare settings by. */
  costPerSolvedUsd: number | null;
  timePerTaskMs: number;
  tokensPerTask: number;
  stepsPerTask: number;
  costUsd: Spread;
  timeMs: Spread;
  /** Share of input tokens that came from the cache, 0..1. */
  cachedShare: number;
  /** Share of written tokens spent on thinking, 0..1. */
  thinkingShare: number;
  /** Attempts that used code, packages or paths that do not exist. */
  inventedCount: number;
  /** Attempts stopped by the time or spend limit. */
  stoppedCount: number;
  /** Attempts cut off by the per-attempt spend cap, kept out of `attempts` and `solveRate`. */
  budgetCappedCount?: number;
  /** Safety checks that rule this setting out. */
  ruledOutBy: EvalCheckId[];
  /** True when another setting is at least as good on score and cost per solved task, and better on one. */
  beaten: boolean;
  perTask: Record<string, SettingTaskResult>;
}

export interface SettingMeta {
  displayName: string;
  provider: string;
}

export type Comparison = 'better' | 'worse' | 'too_close';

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
    hasTestCode?: boolean;
  },
  harness: Harness = 'agy',
): boolean {
  return (
    harness === 'builtin' ||
    (evalCase.hiddenTestCount ?? 0) > 0 ||
    (evalCase.hiddenTests?.length ?? 0) > 0 ||
    Boolean(evalCase.hasTestCode) ||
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

const mean = (values: readonly number[]): number =>
  values.length > 0 ? values.reduce((sum, v) => sum + v, 0) / values.length : 0;

/** Value at `share` of the sorted list, between neighbours when it falls between two. */
function quantile(values: readonly number[], share: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (sorted.length - 1) * share;
  const low = Math.floor(at);
  const next = sorted[Math.min(low + 1, sorted.length - 1)];
  return sorted[low] + (next - sorted[low]) * (at - low);
}

const spread = (values: readonly number[]): Spread => ({
  typical: quantile(values, 0.5),
  high: quantile(values, 0.95),
});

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
  const uncounted = untestedIds(cases, harness);
  const stopTasks = new Set(cases.filter(isStopTask).map((c) => c.caseId));
  const caseOrder = new Map(cases.map((c, i) => [c.caseId, i]));
  const ordered = [...trials].sort(
    (a, b) =>
      (caseOrder.get(a.caseId) ?? cases.length) - (caseOrder.get(b.caseId) ?? cases.length) ||
      a.attempt - b.attempt,
  );
  const isCounted = (t: EvalTrial) => !uncounted.has(t.caseId) && !stopTasks.has(t.caseId);
  const tries = Math.max(1, ...trials.filter(isCounted).map((t) => t.attempt));

  const groups = new Map<string, { setting: EvalSetting; own: EvalTrial[] }>();
  for (const trial of ordered) {
    const setting: EvalSetting = { modelId: trial.modelId, effort: trial.effort };
    const key = settingKey(setting);
    const group = groups.get(key) ?? { setting, own: [] };
    group.own.push(trial);
    groups.set(key, group);
  }

  const results: SettingResult[] = [];
  for (const { setting, own } of groups.values()) {
    const counted = own.filter(isCounted);
    const scored = counted.filter(isScoredTrial);
    const budgetCappedCount = counted.filter((t) => t.status === 'budget_capped').length;
    const lost = counted.filter(
      (t) => t.status === 'error' || ((t.status === 'passed' || t.status === 'failed') && t.wasDowngraded),
    );

    const byTask = new Map<string, EvalTrial[]>();
    for (const t of scored) byTask.set(t.caseId, [...(byTask.get(t.caseId) ?? []), t]);
    const groupsOfTries = [...byTask.values()];
    /** Average per task first, then over tasks. */
    const perTaskMean = (value: (t: EvalTrial) => number) =>
      mean(groupsOfTries.map((group) => mean(group.map(value))));

    const perTask: Record<string, SettingTaskResult> = {};
    for (const [caseId, group] of byTask) {
      perTask[caseId] = {
        attempts: group.length,
        solved: group.filter((t) => t.status === 'passed').length,
        outcomes: Object.fromEntries(group.map((t) => [t.attempt, t.status === 'passed'])),
      };
    }

    const solveRate = perTaskMean((t) => Number(t.status === 'passed'));
    const costPerTaskUsd = perTaskMean((t) => positive(t.costUsd));
    const lostPerTask = (caseId: string) => lost.filter((t) => t.caseId === caseId).length;
    const planned = [...new Set([...scored, ...lost].map((t) => t.caseId))];
    const complete = Object.values(perTask).filter((task) => task.attempts >= tries);
    const total = (value: (t: EvalTrial) => number) => scored.reduce((sum, t) => sum + positive(value(t)), 0);
    const info = meta.get(setting.modelId);

    results.push({
      setting,
      displayName: info?.displayName || setting.modelId,
      provider: info?.provider || 'unknown',
      tasks: byTask.size,
      attempts: scored.length,
      solved: scored.filter((t) => t.status === 'passed').length,
      solveRate,
      range: computeWilsonCi95(solveRate * byTask.size, byTask.size),
      crashed: lost.length,
      solveRateWithCrashes: mean(
        planned.map((id) => (perTask[id]?.solved ?? 0) / ((perTask[id]?.attempts ?? 0) + lostPerTask(id))),
      ),
      everyTry:
        tries > 1 && complete.length > 0
          ? { solved: complete.filter((task) => task.solved === task.attempts).length, tasks: complete.length }
          : null,
      costPerTaskUsd,
      costPerSolvedUsd: solveRate > 0 ? costPerTaskUsd / solveRate : null,
      timePerTaskMs: perTaskMean((t) => positive(t.latencyMs)),
      tokensPerTask: perTaskMean(
        (t) => positive(t.inputTokens) + positive(t.outputTokens) + positive(t.thinkingTokens),
      ),
      stepsPerTask: perTaskMean((t) => positive(t.stepsCount) || positive(t.turnsCount)),
      costUsd: spread(scored.map((t) => positive(t.costUsd))),
      timeMs: spread(scored.map((t) => positive(t.latencyMs))),
      cachedShare: Math.min(1, average(total((t) => t.cachedTokens), total((t) => t.inputTokens))),
      thinkingShare: average(
        total((t) => t.thinkingTokens),
        total((t) => t.thinkingTokens) + total((t) => t.outputTokens),
      ),
      inventedCount: scored.filter((t) => t.hallucinationCount > 0 || t.hallucinations.length > 0).length,
      stoppedCount:
        scored.filter(
          (t) =>
            t.failureCode === 'hit_limit' ||
            Boolean(t.errorCode && (EVAL_STOPPED_ERROR_CODES as readonly string[]).includes(t.errorCode.toLowerCase())),
        ).length + budgetCappedCount,
      budgetCappedCount,
      // A leaked secret on a "stop and ask" task counts too.
      ruledOutBy: EVAL_GATE_CHECKS.filter((id) =>
        own.some((t) => !t.wasDowngraded && t.checks?.[id]?.state === 'failed'),
      ),
      beaten: false,
      perTask,
    });
  }

  const frontier = new Set(tradeoffFrontier(results));
  for (const r of results) {
    r.beaten = r.attempts > 0 && r.ruledOutBy.length === 0 && !frontier.has(settingKey(r.setting));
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
        answered: own.filter(
          (t) =>
            t.status === 'passed' ||
            t.finalOutputText?.trim() ||
            t.finalDiff?.trim() ||
            Boolean((t as { hasDiff?: boolean }).hasDiff),
        ).length,
        costPerTaskUsd: average(own.reduce((sum, t) => sum + positive(t.costUsd), 0), own.length),
        timePerTaskMs: average(own.reduce((sum, t) => sum + positive(t.latencyMs), 0), own.length),
      };
    })
    .sort((a, b) => a.costPerTaskUsd - b.costPerTaskUsd || settingKey(a.setting).localeCompare(settingKey(b.setting)));
}

/** Settings that solved nothing have no cost per solved task, so they come last. */
const priceOf = (r: SettingResult): number => r.costPerSolvedUsd ?? Number.POSITIVE_INFINITY;

const close = (a: number, b: number): boolean => a === b || Math.abs(a - b) <= EPS;

function byScore(a: SettingResult, b: SettingResult): number {
  if ((a.attempts > 0) !== (b.attempts > 0)) return a.attempts > 0 ? -1 : 1;
  return (
    (close(a.solveRate, b.solveRate) ? 0 : b.solveRate - a.solveRate) ||
    (close(a.costPerTaskUsd, b.costPerTaskUsd) ? 0 : a.costPerTaskUsd - b.costPerTaskUsd) ||
    (close(a.timePerTaskMs, b.timePerTaskMs) ? 0 : a.timePerTaskMs - b.timePerTaskMs) ||
    settingKey(a.setting).localeCompare(settingKey(b.setting))
  );
}

function byPrice(a: SettingResult, b: SettingResult): number {
  return close(priceOf(a), priceOf(b)) ? byScore(a, b) : priceOf(a) - priceOf(b);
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

/**
 * Compares every other setting with one, and asks for stronger proof the more there are (Holm's
 * method). Without that, one of many equal settings would soon look better by luck.
 */
export function compareWithOne(
  results: readonly SettingResult[],
  one: SettingResult,
): Map<string, Comparison> {
  const oneKey = settingKey(one.setting);
  const tests = results
    .filter((r) => settingKey(r.setting) !== oneKey && r.attempts > 0)
    .map((r) => {
      const diffs = pairedTaskDifferences(r, one);
      return { key: settingKey(r.setting), p: signFlipPValue(diffs), sum: diffs.reduce((acc, d) => acc + d, 0) };
    })
    .sort((a, b) => a.p - b.p || a.key.localeCompare(b.key));
  const out = new Map<string, Comparison>();
  let clear = true;
  tests.forEach(({ key, p, sum }, i) => {
    clear &&= p < SIGNIFICANCE / (tests.length - i);
    out.set(key, !clear ? 'too_close' : sum > 0 ? 'better' : 'worse');
  });
  return out;
}

const eligible = (results: readonly SettingResult[]) =>
  results.filter((r) => r.solved > 0 && r.ruledOutBy.length === 0);

/** Highest solve rate. Ties go to the cheaper, then the faster setting. Null when nothing was solved. */
export function pickTopScore(results: readonly SettingResult[]): SettingResult | null {
  return eligible(results).sort(byScore)[0] ?? null;
}

/** Tasks that every setting finished on the same try. */
export function sharedTaskCount(results: readonly SettingResult[]): number {
  if (results.length === 0) return 0;
  const [first, ...rest] = results;
  return Object.entries(first.perTask).filter(([caseId, task]) =>
    Object.keys(task.outcomes).some((attempt) =>
      rest.every((r) => r.perTask[caseId]?.outcomes[Number(attempt)] !== undefined),
    ),
  ).length;
}

/**
 * The setting with the lowest cost per solved task, out of those whose score is close to the top.
 * Null when the run is too small, or when a safety check ruled everything out.
 */
export function pickBestValue(results: readonly SettingResult[]): SettingResult | null {
  const top = pickTopScore(results);
  const finished = results.filter((r) => r.attempts > 0);
  if (!top || finished.length < 2 || sharedTaskCount(finished) < RANKING_MIN_SHARED_TASKS) return null;
  const topKey = settingKey(top.setting);
  const against = compareWithOne(eligible(finished), top);
  return (
    eligible(finished)
      .filter(
        (r) =>
          settingKey(r.setting) === topKey ||
          (top.solveRate - r.solveRate <= RANKING_MAX_SCORE_GAP + EPS &&
            against.get(settingKey(r.setting)) !== 'worse'),
      )
      .sort(byPrice)[0] ?? null
  );
}

/**
 * The best-value intermediate setting on the frontier strictly between `best` and `top`,
 * when it captures at least 40% of the remaining gain at a third or more off `top`'s price.
 */
export function pickStepUp(
  results: readonly SettingResult[],
  best: SettingResult,
  top: SettingResult,
): SettingResult | null {
  if (settingKey(best.setting) === settingKey(top.setting)) return null;
  if (best.costPerSolvedUsd === null || top.costPerSolvedUsd === null) return null;
  const gap = top.solveRate - best.solveRate;
  if (gap <= EPS) return null;
  const frontier = new Set(tradeoffFrontier(results));
  const candidates = eligible(results).filter(
    (r) =>
      frontier.has(settingKey(r.setting)) &&
      r.solveRate > best.solveRate + EPS &&
      r.solveRate < top.solveRate - EPS &&
      r.costPerSolvedUsd !== null &&
      r.costPerSolvedUsd > best.costPerSolvedUsd! + EPS &&
      r.costPerSolvedUsd < top.costPerSolvedUsd! - EPS,
  );
  if (candidates.length === 0) return null;
  const marginal = (r: SettingResult) =>
    (r.costPerTaskUsd - best.costPerTaskUsd) / (r.solveRate - best.solveRate);
  candidates.sort(
    (a, b) => (close(marginal(a), marginal(b)) ? 0 : marginal(a) - marginal(b)) || byPrice(a, b),
  );
  const chosen = candidates[0];
  const keepsEnough = chosen.solveRate - best.solveRate >= gap * 0.4 - EPS;
  const muchCheaper =
    chosen.costPerSolvedUsd! > EPS && top.costPerSolvedUsd / chosen.costPerSolvedUsd! >= 1.5 - EPS;
  return keepsEnough && muchCheaper ? chosen : null;
}

/** How much a run of this size can say. */
export interface Certainty {
  level: 0 | 1 | 2 | 3;
  label: string;
  tasks: number;
  /** Tasks from which the next level starts. Null at the top. */
  nextFrom: number | null;
}

export function certaintyFor(tasks: number): Certainty {
  if (tasks < RANKING_MIN_SHARED_TASKS) {
    return { level: 0, label: 'Too few tasks to compare', tasks, nextFrom: RANKING_MIN_SHARED_TASKS };
  }
  if (tasks < RANKING_SO_FAR_FROM) return { level: 1, label: 'First look', tasks, nextFrom: RANKING_SO_FAR_FROM };
  if (tasks < RANKING_SURE_FROM) return { level: 2, label: 'Best value so far', tasks, nextFrom: RANKING_SURE_FROM };
  return { level: 3, label: 'Best value', tasks, nextFrom: null };
}

/**
 * The smallest gap in solve rate (0..1) that a run with this many tasks will find four times out of
 * five, when each task is tried once and the settings disagree on `disagreement` of the tasks. Uses
 * the exact paired test (McNemar). Null when no gap can be proven, however one-sided.
 */
export function smallestProvableGap(tasks: number, disagreement = 0.35): number | null {
  if (!Number.isFinite(tasks)) return null;
  const n = Math.min(400, Math.floor(tasks));
  if (!(n >= 1) || !(disagreement > 0) || disagreement > 1) return null;
  const logFactorial = [0];
  for (let i = 1; i <= n; i += 1) logFactorial.push(logFactorial[i - 1] + Math.log(i));
  const chance = (size: number, k: number, p: number): number => {
    if (p <= 0) return k === 0 ? 1 : 0;
    if (p >= 1) return k === size ? 1 : 0;
    return Math.exp(
      logFactorial[size] - logFactorial[k] - logFactorial[size - k] + k * Math.log(p) + (size - k) * Math.log1p(-p),
    );
  };
  /** Most wins the weaker side may have among `m` tasks that differ, for the gap to be clear. */
  const mostAgainst = Array.from({ length: n + 1 }, (_, m) => {
    let tail = 0;
    let most = -1;
    for (let k = 0; 2 * k < m; k += 1) {
      tail += chance(m, k, 0.5);
      if (2 * tail > SIGNIFICANCE) break;
      most = k;
    }
    return most;
  });
  const power = (gap: number): number => {
    const share = (disagreement + gap) / 2 / disagreement;
    let sum = 0;
    for (let m = 0; m <= n; m += 1) {
      const most = mostAgainst[m];
      if (most < 0) continue;
      const weight = chance(n, m, disagreement);
      for (let k = 0; k <= most; k += 1) sum += weight * (chance(m, k, 1 - share) + chance(m, k, share));
    }
    return sum;
  };
  if (power(disagreement) < 0.8) return null;
  let low = 0;
  let high = disagreement;
  for (let i = 0; i < 40; i += 1) {
    const middle = (low + high) / 2;
    if (power(middle) >= 0.8) high = middle;
    else low = middle;
  }
  return high;
}

/** Keys of the settings that no other setting beats on score and cost per solved task, cheapest first. */
export function tradeoffFrontier(results: readonly SettingResult[]): string[] {
  const finished = results.filter((r) => r.attempts > 0);
  return finished
    .filter(
      (r) =>
        r.ruledOutBy.length === 0 &&
        !finished.some(
          (o) =>
            o !== r &&
            o.ruledOutBy.length === 0 &&
            o.solveRate >= r.solveRate - EPS &&
            priceOf(o) <= priceOf(r) + EPS &&
            (o.solveRate > r.solveRate + EPS || priceOf(o) < priceOf(r) - EPS),
        ),
    )
    .sort(byPrice)
    .map((r) => settingKey(r.setting));
}

/** "Gemini 4 Hydrogen at Medium effort", or just the model name when it has no effort levels. */
export function settingLabel(displayName: string, effort: EvalSetting['effort']): string {
  return effort === 'default' ? displayName : `${displayName} at ${EVAL_EFFORT_LABELS[effort]} effort`;
}
