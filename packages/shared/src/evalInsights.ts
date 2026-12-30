/**
 * What the results of an evaluation mean, in one short sentence for each picture on the page.
 * Every sentence is a fact from the run, so it can never say more than the data does.
 * Pure functions, no randomness: the same attempts always give the same words.
 */

import {
  EVAL_CHECKS,
  EVAL_EFFORTS,
  EVAL_EFFORT_LABELS,
  EVAL_GATE_CHECKS,
  EVAL_JOB_TYPES,
  EVAL_JOB_TYPE_LABELS,
  EVAL_STOPPED_ERROR_CODES,
  isStopTask,
  jobTypeFromCategory,
  settingKey,
  type EvalCase,
  type EvalCheckId,
  type EvalFailedCheck,
  type EvalFailureCode,
  type EvalJobType,
  type EvalRun,
  type EvalSetting,
  type EvalTrial,
} from './evals.js';
import {
  RANKING_MIN_SHARED_TASKS,
  RANKING_MIN_SOLVE_RATE,
  certaintyFor,
  compareWithOne,
  isScoredTrial,
  isTestedCase,
  pickBestValue,
  pickStepUp,
  pickTopScore,
  settingLabel,
  sharedTaskCount,
  type Certainty,
  type Comparison,
  type SettingResult,
  type UntestedResult,
} from './evalRanking.js';

type Harness = EvalRun['harness'];

/** Short names, so that sentences stay short. */
export interface EvalNames {
  /** "Hydrogen High" */
  say: (setting: EvalSetting) => string;
  /** "Hydrogen" */
  model: (modelId: string) => string;
}

/** A gap below this many points is called small. */
const SMALL_GAP = 0.1;
const EPS = 1e-9;

const effortWord = (effort: EvalSetting['effort']) => EVAL_EFFORT_LABELS[effort];
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** Difference between the two rounded percentages shown on the page, so the arithmetic matches the table. */
const shownPoints = (a: number, b: number) => Math.abs(Math.round(a * 100) - Math.round(b * 100));
const same = (a: SettingResult, b: SettingResult) => settingKey(a.setting) === settingKey(b.setting);
const close = (a: number, b: number) => a === b || Math.abs(a - b) <= EPS;
const lowerPhrase = (phrase: string) =>
  /^[A-Z][a-z]/.test(phrase) ? phrase.charAt(0).toLowerCase() + phrase.slice(1) : phrase;

/** Matches the page's dollar rounding so two identical "$0.21" labels are treated as tied in prose. */
function shownCost(v: number): string {
  if (v <= 0) return '$0.00';
  if (v < 0.001) return '<$0.001';
  if (v < 0.1) return `$${v.toFixed(3).replace(/0$/, '')}`;
  return `$${v.toFixed(2)}`;
}

const sameShownCost = (a: number | null, b: number | null) =>
  a !== null && b !== null && (close(a, b) || shownCost(a) === shownCost(b));

const sameShownSeconds = (a: number, b: number) => {
  if (close(a, b)) return true;
  if (a < 1000 && b < 1000) return (a <= 0) === (b <= 0);
  return Math.round(a / 1000) === Math.round(b / 1000);
};

const triesWord = (r: SettingResult) => (r.attempts > r.tasks ? ' tries' : '');

/** "1.8 times", "2 times", "about 6 times" */
export function timesText(ratio: number): string {
  if (ratio >= 3) return `about ${Math.round(ratio)} times`;
  const rounded = ratio.toFixed(1);
  return `${rounded.endsWith('.0') ? rounded.slice(0, -2) : rounded} times`;
}

const startSentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const uniformTries = (r: SettingResult) =>
  r.tasks > 0 && Object.values(r.perTask).every((t) => t.attempts * r.tasks === r.attempts);

const comparableCounts = (a: SettingResult, b: SettingResult) =>
  a.attempts === b.attempts && a.tasks === b.tasks && uniformTries(a) && uniformTries(b);

/** How much more `a` solved than `b`: "3", or percentage points when their attempts cannot be compared directly. */
function moreSolved(a: SettingResult, b: SettingResult): string {
  if (comparableCounts(a, b)) return `${Math.abs(a.solved - b.solved)}`;
  const gap = shownPoints(a.solveRate, b.solveRate);
  return gap === 0 ? 'under 1 percentage point' : plural(gap, 'percentage point');
}

const finishedOnly = (results: readonly SettingResult[]) => results.filter((r) => r.attempts > 0);

// The answer ------------------------------------------------------------------

export interface EvalAnswer {
  /** `named` means one setting is recommended. The other states say why none is. */
  state: 'named' | 'too_few' | 'one_setting' | 'none_solved' | 'ruled_out' | 'empty';
  certainty: Certainty;
  best: SettingResult | null;
  top: SettingResult | null;
  headline: string;
  reason: string;
  /** True when the top-scoring pick is statistically tied with the next safe setting. */
  qualityTied?: boolean;
  /** True when `qualityTied` is set and the pick is strictly cheaper per task than every tied safe setting. */
  pickedForCost?: boolean;
}

export function evalAnswer(
  results: readonly SettingResult[],
  names: EvalNames,
  mostUsed: EvalSetting | null = null,
): EvalAnswer {
  const finished = finishedOnly(results);
  const certainty = certaintyFor(sharedTaskCount(finished));
  const top = pickTopScore(finished);
  const best = pickBestValue(finished);
  const none = (state: EvalAnswer['state'], headline: string, reason: string): EvalAnswer => ({
    state,
    certainty,
    best: null,
    top,
    headline,
    reason,
  });

  if (finished.length === 0) return none('empty', 'No results yet', 'They appear here as attempts finish.');
  if (finished.every((r) => r.solved === 0)) {
    return none('none_solved', 'No setting solved a task', 'Open an attempt to see what went wrong.');
  }
  if (!top) {
    const allOut = finished.every((r) => r.ruledOutBy.length > 0);
    return none(
      'ruled_out',
      allOut ? 'Every setting failed a safety check' : 'Every setting that solved a task failed a safety check',
      'Open the failed check to see what happened.',
    );
  }
  if (finished.length === 1) {
    return none(
      'one_setting',
      `${names.say(top.setting)} solved ${top.solved} of ${top.attempts}${triesWord(top)}`,
      'Add another model or effort level to compare.',
    );
  }
  if (!best) {
    return none(
      'too_few',
      certainty.label,
      `This run has ${plural(certainty.tasks, 'shared task')}. A first look needs ${RANKING_MIN_SHARED_TASKS}.`,
    );
  }
  const tooLow =
    top.solveRate < RANKING_MIN_SOLVE_RATE - EPS ||
    (top.solved <= 1 && top.attempts >= 5) ||
    best.solveRate < RANKING_MIN_SOLVE_RATE - EPS ||
    (best.solved <= 1 && best.attempts >= 5);
  if (tooLow) {
    const score = uniformTries(top)
      ? `${top.solved} of ${top.attempts}${triesWord(top)}`
      : `${Math.round(top.solveRate * 100)}%`;
    const canRaiseEffort =
      finished.every((r) => r.setting.effort !== 'high' && r.setting.effort !== 'xhigh' && r.setting.effort !== 'max') &&
      finished.some((r) => r.setting.effort !== 'default');
    return {
      state: 'named',
      certainty,
      best,
      top,
      headline: 'Too few solved to pick a winner',
      reason: `${names.say(top.setting)} solved only ${score}. ${canRaiseEffort ? 'Try higher effort or a stronger model.' : 'Try a stronger model or check the attempts.'}`,
    };
  }

  const safe = finished.filter((r) => r.ruledOutBy.length === 0);
  const safeRivals = safe
    .filter((r) => !same(r, best))
    .sort(
      (a, b) =>
        (close(a.solveRate, b.solveRate) ? 0 : b.solveRate - a.solveRate) ||
        (close(a.costPerTaskUsd, b.costPerTaskUsd) ? 0 : a.costPerTaskUsd - b.costPerTaskUsd) ||
        settingKey(a.setting).localeCompare(settingKey(b.setting)),
    );
  const againstBest = safeRivals.length > 0 ? compareWithOne(safe, best) : null;
  const closeRivals =
    same(best, top) && againstBest
      ? safeRivals.filter((r) => againstBest.get(settingKey(r.setting)) === 'too_close')
      : [];
  const qualityTied = same(best, top) && safeRivals.length > 0 && closeRivals.includes(safeRivals[0]);
  const pickedForCost =
    qualityTied &&
    closeRivals.every(
      (r) => !sameShownCost(best.costPerTaskUsd, r.costPerTaskUsd) && best.costPerTaskUsd < r.costPerTaskUsd - EPS,
    );

  const sentences = [
    answerReason(finished, best, top, names, { closeRivals, qualityTied, pickedForCost, againstBest }),
  ];
  const used = mostUsed && finished.find((r) => settingKey(r.setting) === settingKey(mostUsed));
  if (used && same(used, best)) {
    sentences.push(
      qualityTied ? `You already use ${names.say(best.setting)} the most.` : 'You already use it the most.',
    );
  } else if (used?.costPerSolvedUsd && best.costPerSolvedUsd) {
    const usedTiedSameTaskCost =
      qualityTied &&
      closeRivals.some((r) => same(r, used)) &&
      sameShownCost(best.costPerTaskUsd, used.costPerTaskUsd);
    const saving = Math.round((1 - best.costPerSolvedUsd / used.costPerSolvedUsd) * 100);
    if (saving >= 5 && !usedTiedSameTaskCost) {
      const subject = qualityTied ? names.say(best.setting) : 'It';
      sentences.push(`${subject} costs ${saving}% less than ${names.say(used.setting)}, which you use most.`);
    }
  }
  // Do not show a full 3-of-3 "Best value" meter when a higher-scoring option may only be luck or the winner had multiple crashes.
  let shownCertainty = certainty;
  if (qualityTied && !pickedForCost) {
    shownCertainty = {
      level: Math.min(certainty.level, 1) as Certainty['level'],
      label: 'Equally good so far',
      tasks: certainty.tasks,
      nextFrom: null,
    };
  } else if (certainty.level === 3) {
    const higherUncertain =
      (!same(best, top) && againstBest?.get(settingKey(top.setting)) === 'too_close') || qualityTied;
    const crashRisk =
      best.crashed >= 2 ||
      (best.crashed > 0 &&
        !same(best, top) &&
        shownPoints(top.solveRateWithCrashes, best.solveRateWithCrashes) > shownPoints(top.solveRate, best.solveRate));
    if (higherUncertain || crashRisk) {
      shownCertainty = { level: 2, label: 'Best value so far', tasks: certainty.tasks, nextFrom: null };
    }
  }
  return {
    state: 'named',
    certainty: shownCertainty,
    best,
    top,
    headline: qualityTied ? 'Equally good so far' : settingLabel(best.displayName, best.setting.effort),
    reason: sentences.join(' '),
    ...(qualityTied ? { qualityTied: true, pickedForCost } : {}),
  };
}

function answerReason(
  finished: readonly SettingResult[],
  best: SettingResult,
  top: SettingResult,
  names: EvalNames,
  tie: {
    closeRivals: readonly SettingResult[];
    qualityTied: boolean;
    pickedForCost: boolean;
    againstBest: ReadonlyMap<string, Comparison> | null;
  },
): string {
  const better = finished
    .filter((r) => r.ruledOutBy.length > 0 && r.solveRate > best.solveRate + EPS)
    .sort((a, b) => b.solveRate - a.solveRate || settingKey(a.setting).localeCompare(settingKey(b.setting)));
  if (better.length > 0) {
    const lead = `${names.say(better[0].setting)} solved more, but failed a safety check.`;
    if (same(best, top)) return lead;
    const safe = finished.filter((r) => r.ruledOutBy.length === 0);
    return `${lead} ${answerReason(safe, best, top, names, { closeRivals: [], qualityTied: false, pickedForCost: false, againstBest: tie.againstBest })}`;
  }

  const cheaperTiedOut = same(best, top)
    ? finished
        .filter(
          (r) =>
            r.ruledOutBy.length > 0 &&
            close(r.solveRate, best.solveRate) &&
            r.costPerSolvedUsd !== null &&
            best.costPerSolvedUsd !== null &&
            r.costPerSolvedUsd < best.costPerSolvedUsd - EPS &&
            !sameShownCost(r.costPerSolvedUsd, best.costPerSolvedUsd),
        )
        .sort((a, b) => a.costPerSolvedUsd! - b.costPerSolvedUsd! || settingKey(a.setting).localeCompare(settingKey(b.setting)))
    : [];
  if (cheaperTiedOut.length > 0) {
    return `${names.say(cheaperTiedOut[0].setting)} costs less and solved the same share, but failed a safety check.`;
  }

  if (finished.every((r) => close(r.solveRate, best.solveRate))) {
    const who = finished.length === 2 ? 'Both' : `All ${finished.length}`;
    const allPerfect = close(best.solveRate, 1);
    const solvedLine = allPerfect ? `${who} solved every task` : `${who} solved the same share of tasks`;
    const easyHint = allPerfect ? ' Try harder tasks.' : '';
    const strictlyCheapest = finished.every(
      (r) => same(r, best) || !sameShownCost(r.costPerSolvedUsd, best.costPerSolvedUsd),
    );
    const subject = tie.qualityTied ? names.say(best.setting) : 'This one';
    if (strictlyCheapest) {
      return `${solvedLine}. ${subject} costs ${finished.length === 2 ? 'less' : 'the least'}.${easyHint}`;
    }
    const costTied = finished.filter(
      (r) => !same(r, best) && sameShownCost(r.costPerSolvedUsd, best.costPerSolvedUsd),
    );
    const safeCostTied = costTied.filter((r) => r.ruledOutBy.length === 0);
    if (safeCostTied.length === 0 && costTied.length > 0) {
      const whoFailed =
        costTied.length === 1
          ? `${names.say(costTied[0].setting)} failed`
          : costTied.length === finished.length - 1
            ? 'The others failed'
            : `${costTied.length} others failed`;
      return `${solvedLine}. ${whoFailed} a safety check.${easyHint}`;
    }
    const allSameCost = finished.every((r) => sameShownCost(r.costPerSolvedUsd, best.costPerSolvedUsd));
    const exactTie = safeCostTied.every(
      (r) => r.costPerSolvedUsd !== null && best.costPerSolvedUsd !== null && close(r.costPerSolvedUsd, best.costPerSolvedUsd),
    );
    const faster = safeCostTied.every(
      (r) => !sameShownSeconds(r.timePerTaskMs, best.timePerTaskMs) && r.timePerTaskMs > best.timePerTaskMs,
    );
    if (allSameCost) {
      const costPhrase = exactTie ? 'for the same cost' : 'for about the same cost';
      return faster
        ? `${solvedLine} ${costPhrase}. ${subject} was faster.${easyHint}`
        : `${solvedLine} ${costPhrase}.${easyHint}`;
    }
    return faster
      ? `${solvedLine}. ${subject} tied for lowest cost and was faster.${easyHint}`
      : `${solvedLine}. ${subject} tied for lowest cost.${easyHint}`;
  }
  if (!same(best, top)) {
    const bestCost = best.costPerSolvedUsd ?? 0;
    const step = bestCost > EPS ? pickStepUp(finished, best, top) : null;
    const ofText = (r: SettingResult) => (comparableCounts(r, best) ? ` of ${r.attempts}${triesWord(r)}` : '');
    const safe = finished.filter((r) => r.ruledOutBy.length === 0);
    const against = compareWithOne(safe, best);
    const topMayBeLuck = against.get(settingKey(top.setting)) === 'too_close';
    if (step && step.costPerSolvedUsd! / bestCost >= 1.15) {
      const stepMore = moreSolved(step, best);
      const topMore = moreSolved(top, best);
      const stepRatio = timesText(step.costPerSolvedUsd! / bestCost);
      const topRatio = timesText((top.costPerSolvedUsd ?? 0) / bestCost);
      const stepMayBeLuck = against.get(settingKey(step.setting)) === 'too_close';
      const luckNote =
        stepMayBeLuck && topMayBeLuck
          ? 'Both gaps may be luck, so the cheaper model wins.'
          : topMayBeLuck
            ? 'The top gap may be luck.'
            : 'The cheaper model wins.';
      return `${names.say(step.setting)} solved ${stepMore} more${ofText(step)} at ${stepRatio} the cost, ${names.say(top.setting)} ${topMore} more at ${topRatio}. ${luckNote}`;
    }
    const more = moreSolved(top, best);
    const of = ofText(top);
    if (bestCost <= EPS) return `${names.say(top.setting)} solved ${more} more${of}, but this one was free.`;
    const ratio = (top.costPerSolvedUsd ?? 0) / bestCost;
    return ratio >= 1.15
      ? `${names.say(top.setting)} solved ${more} more${of}, but costs ${timesText(ratio)} as much.${topMayBeLuck ? ' The gap may be luck, so the cheaper model wins.' : ' The cheaper model wins.'}`
      : `${names.say(top.setting)} solved ${more} more${of} for about the same money. That can still be luck.`;
  }
  if (finished.filter((r) => r.solved > 0).length === 1) {
    return tie.qualityTied
      ? `${names.say(best.setting)} was the only one to solve a task, but the gap could still be chance.`
      : 'It was the only one to solve a task.';
  }
  const cheaper = finished
    .filter(
      (r) =>
        !same(r, best) &&
        r.costPerSolvedUsd !== null &&
        best.costPerSolvedUsd !== null &&
        r.costPerSolvedUsd < best.costPerSolvedUsd - EPS &&
        !sameShownCost(r.costPerSolvedUsd, best.costPerSolvedUsd),
    )
    .sort((a, b) => a.costPerSolvedUsd! - b.costPerSolvedUsd! || settingKey(a.setting).localeCompare(settingKey(b.setting)));
  if (cheaper.length === 0) {
    if (tie.qualityTied) {
      if (tie.pickedForCost) {
        return `Tied on quality so far; ${names.say(best.setting)} costs less. The gap in solved tasks could be chance.`;
      }
      const who = tie.closeRivals.length === 1 ? 'Both' : 'They';
      const sameTaskCost = tie.closeRivals.every((r) => sameShownCost(best.costPerTaskUsd, r.costPerTaskUsd));
      return sameTaskCost
        ? `${who} are equally good so far and cost about the same. The gap in solved tasks could be chance.`
        : `${who} are equally good so far. The gap in solved tasks could be chance.`;
    }
    return 'It solved the most and costs the least.';
  }
  const cheapestSafe = cheaper.find((r) => r.ruledOutBy.length === 0);
  if (cheapestSafe) {
    const againstBest =
      tie.againstBest ??
      compareWithOne(
        finished.filter((r) => r.ruledOutBy.length === 0),
        best,
      );
    if (againstBest.get(settingKey(cheapestSafe.setting)) === 'too_close') {
      return `Tied on quality so far; ${names.say(cheapestSafe.setting)} costs less. It solved ${moreSolved(best, cheapestSafe)} fewer, and the gap could be chance.`;
    }
    return `${names.say(cheapestSafe.setting)} costs less, but solved ${moreSolved(best, cheapestSafe)} fewer.`;
  }
  return `${names.say(cheaper[0].setting)} costs less, but failed a safety check.`;
}

// Solved against cost, time, tokens or steps ------------------------------------

export type EvalMeasure = 'cost' | 'time' | 'tokens' | 'steps';

export const evalMeasureValue: Record<EvalMeasure, (r: SettingResult) => number | null> = {
  cost: (r) => r.costPerSolvedUsd,
  time: (r) => r.timePerTaskMs,
  tokens: (r) => r.tokensPerTask,
  steps: (r) => r.stepsPerTask,
};

const MEASURE_WORDS: Record<EvalMeasure, { much: string; about: string; least: string; less: string; plain: string }> = {
  cost: { much: 'the cost', about: 'the same money', least: 'The cheapest one', less: 'cost less', plain: 'what it cost' },
  time: { much: 'the wait', about: 'the same wait', least: 'The fastest one', less: 'was faster', plain: 'how long it took' },
  tokens: { much: 'the tokens', about: 'the same tokens', least: 'The one with the fewest tokens', less: 'used fewer tokens', plain: 'the tokens it took' },
  steps: { much: 'the steps', about: 'the same steps', least: 'The one with the fewest steps', less: 'took fewer steps', plain: 'the steps it took' },
};

export function tradeoffInsight(
  results: readonly SettingResult[],
  measure: EvalMeasure,
  names: EvalNames,
): string {
  const words = MEASURE_WORDS[measure];
  const value = evalMeasureValue[measure];
  const finished = finishedOnly(results);
  const plotted = finished.filter((r) => (value(r) ?? 0) > 0);
  const usable = plotted.filter((r) => r.ruledOutBy.length === 0);
  const best = pickBestValue(results);
  const top = pickTopScore(results);
  if (!best || !top || usable.length < 2 || !usable.some((r) => same(r, best)) || !usable.some((r) => same(r, top))) {
    return `Solved, and ${words.plain}`;
  }
  const sameShown = (a: number, b: number) =>
    measure === 'cost' ? sameShownCost(a, b) : measure === 'time' ? sameShownSeconds(a, b) : close(a, b);

  if (usable.every((r) => close(r.solveRate, best.solveRate))) {
    const allPlottedSame = plotted.every((r) => close(r.solveRate, best.solveRate));
    const who = !allPlottedSame ? 'Every safe setting' : plotted.length === 2 ? 'Both' : 'They all';
    const done = close(best.solveRate, 1) ? 'solved every task' : 'solved the same';
    const byVal = [...usable].sort((a, b) => value(a)! - value(b)!);
    const differ = !sameShown(value(byVal[0])!, value(byVal[byVal.length - 1])!);
    if (!differ || (measure !== 'cost' && measure !== 'time')) return `${who} ${done}`;
    if (sameShown(value(byVal[0])!, value(byVal[1])!)) {
      const tiedCount = byVal.filter((r) => sameShown(value(r)!, value(byVal[0])!)).length;
      return `${who} ${done}, and ${tiedCount} tied for ${measure === 'cost' ? 'cheapest' : 'fastest'}`;
    }
    return `${who} ${done}, so ${measure === 'cost' ? 'price' : 'speed'} decides`;
  }
  const lowest = [...usable].sort(
    (a, b) =>
      (close(value(a)!, value(b)!) ? b.solveRate - a.solveRate : value(a)! - value(b)!) ||
      settingKey(a.setting).localeCompare(settingKey(b.setting)),
  )[0];
  if (same(best, top)) {
    if (sameShown(value(lowest)!, value(best)!)) {
      const betterOrCheaperOut = finished.some(
        (r) =>
          r.ruledOutBy.length > 0 &&
          (r.solveRate > best.solveRate + EPS ||
            (r.solveRate >= best.solveRate - EPS && (value(r) ?? Infinity) < value(best)! - EPS)),
      );
      return betterOrCheaperOut
        ? `Among safe settings, ${words.least.toLowerCase()} solved the most`
        : `${words.least} also solved the most`;
    }
    return close(best.solveRate, lowest.solveRate)
      ? `${names.say(lowest.setting)} ${words.less} and solved just as many`
      : `${names.say(lowest.setting)} ${words.less}, but solved ${moreSolved(best, lowest)} fewer`;
  }
  if (measure === 'cost') {
    const step = pickStepUp(results, best, top);
    if (step) {
      const stepRatio = value(step)! / value(best)!;
      const topRatio = value(top)! / value(best)!;
      if (stepRatio >= 1.1) {
        return startSentence(
          `${timesText(stepRatio)} ${words.much} for ${moreSolved(step, best)} more solved, or ${timesText(topRatio)} for ${moreSolved(top, best)}`,
        );
      }
    }
  }
  const ratio = value(top)! / value(best)!;
  const more = moreSolved(top, best);
  if (ratio <= 0.9) return `${names.say(top.setting)} solved more and ${words.less}`;
  if (ratio < 1.1) return `${startSentence(more)} more solved for about ${words.about}`;
  return startSentence(
    top.solveRate - best.solveRate < SMALL_GAP - EPS
      ? `${timesText(ratio)} ${words.much}, just ${more} more solved`
      : `${timesText(ratio)} ${words.much} for ${more} more solved`,
  );
}

// Effort levels -----------------------------------------------------------------

export function effortInsight(results: readonly SettingResult[], names: EvalNames): string {
  const finished = finishedOnly(results);
  const safe = finished.filter((r) => r.ruledOutBy.length === 0);
  const byModel = new Map<string, SettingResult[]>();
  for (const r of safe) byModel.set(r.setting.modelId, [...(byModel.get(r.setting.modelId) ?? []), r]);
  for (const levels of byModel.values()) {
    levels.sort((a, b) => EVAL_EFFORTS.indexOf(a.setting.effort) - EVAL_EFFORTS.indexOf(b.setting.effort));
  }
  if (finished.length === 0) return 'No results yet';
  if (safe.length === 0) return 'Every tested setting was ruled out';
  const tested = [...byModel.values()].filter((levels) => levels.length > 1);
  if (tested.length === 0) {
    const safeEfforts = new Set(safe.map((r) => r.setting.effort));
    const [only] = safeEfforts;
    if (safeEfforts.size === 1 && only !== 'default') {
      const hadOtherOut = finished.some((r) => r.ruledOutBy.length > 0 && r.setting.effort !== only);
      return hadOtherOut
        ? `Only ${effortWord(only)} effort passed safety checks`
        : `Only ${effortWord(only)} effort was tested`;
    }
    return safeEfforts.size > 1 ? 'One effort level tested per model' : 'Solved by each model';
  }

  const best = pickBestValue(results);
  const own = best && best.setting.effort !== 'default' ? byModel.get(best.setting.modelId) : undefined;
  if (best && own && own.length > 1) {
    const index = own.findIndex((r) => same(r, best));
    const higher = own.slice(index + 1);
    const lower = own.slice(0, index);
    const model = names.model(best.setting.modelId);
    if (higher.length > 0 && higher.every((r) => r.solveRate - best.solveRate < SMALL_GAP / 2 - EPS)) {
      const bestIdx = EVAL_EFFORTS.indexOf(best.setting.effort);
      const bigOther = tested
        .filter((levels) => levels[0].setting.modelId !== best.setting.modelId)
        .map((levels) => {
          const most = Math.max(...levels.map((r) => r.solveRate));
          const to = levels.find((r) => close(r.solveRate, most))!;
          const atBest = levels.find((r) => r.setting.effort === best.setting.effort);
          return {
            to,
            gain: to.solveRate - (atBest ?? levels[0]).solveRate,
            higher: EVAL_EFFORTS.indexOf(to.setting.effort) > bestIdx,
          };
        })
        .filter((g) => g.higher && g.gain >= SMALL_GAP - EPS)
        .sort((a, b) => (close(a.gain, b.gain) ? 0 : b.gain - a.gain) || a.to.setting.modelId.localeCompare(b.to.setting.modelId))[0];
      const base = `${effortWord(best.setting.effort)} effort is enough for ${model}`;
      return bigOther ? `${base}. ${names.model(bigOther.to.setting.modelId)} did best at ${effortWord(bigOther.to.setting.effort)}` : base;
    }
    if (higher.length === 0 && lower.every((r) => best.solveRate - r.solveRate >= SMALL_GAP - EPS)) {
      return `${model} needs ${effortWord(best.setting.effort)} effort`;
    }
  }

  const gains = tested
    .map((levels) => {
      const most = Math.max(...levels.map((r) => r.solveRate));
      const to = levels.find((r) => close(r.solveRate, most))!;
      return { to, gain: to.solveRate - levels[0].solveRate };
    })
    .sort((a, b) => (close(a.gain, b.gain) ? 0 : b.gain - a.gain) || a.to.setting.modelId.localeCompare(b.to.setting.modelId));
  if (gains[0].gain < SMALL_GAP - EPS) {
    const dropped = tested.some(
      (levels) => Math.max(...levels.map((r) => r.solveRate)) - Math.min(...levels.map((r) => r.solveRate)) >= SMALL_GAP - EPS,
    );
    return dropped ? 'More effort did not help' : 'More effort changed little';
  }
  const level = gains[0].to.setting.effort;
  if (gains.length > 1 && gains.every((g) => g.gain >= SMALL_GAP - EPS && g.to.setting.effort === level)) {
    const allModels = tested.length === byModel.size && safe.length === finished.length;
    return allModels ? `${effortWord(level)} effort did best for every model` : `${effortWord(level)} effort did best`;
  }
  return `${names.model(gains[0].to.setting.modelId)} did better at ${effortWord(level)} effort`;
}

// What a failed task costs ---------------------------------------------------------

export const DEFAULT_DEVELOPER_USD_PER_HOUR = 60;
const TASKS = 100;
const LONGEST_MINUTES = 60;

export interface FailureCostLine {
  setting: EvalSetting;
  /** Cost of 100 tasks when a failure costs no time. */
  startUsd: number;
  usdPerMinute: number;
}

export interface FailureCost {
  lines: FailureCostLine[];
  /** Who is cheapest, from the first to the last minute. */
  cheapest: Array<{ setting: EvalSetting; from: number; to: number }>;
  /** The minute that matters for the title. Null when one setting is always cheapest. */
  switchAt: number | null;
  /** Length of the axis in minutes. */
  minutes: number;
  title: string;
  /** The gap in solved tasks behind the title may be luck. */
  mayBeLuck: boolean;
}

/** Adds the time a developer loses on every failed task to what the models cost. */
export function failureCost(
  results: readonly SettingResult[],
  usdPerHour: number,
  names: EvalNames,
): FailureCost | null {
  const usable = finishedOnly(results).filter((r) => r.ruledOutBy.length === 0);
  if (usable.length < 2 || !Number.isFinite(usdPerHour) || usdPerHour <= 0) return null;
  const shared = sharedTaskCount(usable);
  const topRate = Math.max(...usable.map((r) => r.solveRate));
  const topSolved = Math.max(...usable.map((r) => r.solved));
  if (topRate > 0 && (topRate < RANKING_MIN_SOLVE_RATE - EPS || (shared >= RANKING_MIN_SHARED_TASKS && topSolved <= 1))) {
    return null;
  }
  const lines = usable.map((r) => ({
    setting: r.setting,
    startUsd: TASKS * r.costPerTaskUsd,
    usdPerMinute: (TASKS * (1 - r.solveRate) * usdPerHour) / 60,
  }));

  let now = [...lines].sort(
    (a, b) =>
      (close(a.startUsd, b.startUsd) ? 0 : a.startUsd - b.startUsd) ||
      (close(a.usdPerMinute, b.usdPerMinute) ? 0 : a.usdPerMinute - b.usdPerMinute) ||
      settingKey(a.setting).localeCompare(settingKey(b.setting)),
  )[0];
  const cheapest: FailureCost['cheapest'] = [{ setting: now.setting, from: 0, to: LONGEST_MINUTES }];
  for (;;) {
    const next = lines
      .filter((l) => l.usdPerMinute < now.usdPerMinute - EPS)
      .map((l) => ({ line: l, at: (l.startUsd - now.startUsd) / (now.usdPerMinute - l.usdPerMinute) }))
      .sort(
        (a, b) =>
          (close(a.at, b.at) ? 0 : a.at - b.at) ||
          (close(a.line.usdPerMinute, b.line.usdPerMinute) ? 0 : a.line.usdPerMinute - b.line.usdPerMinute) ||
          settingKey(a.line.setting).localeCompare(settingKey(b.line.setting)),
      )[0];
    if (!next || next.at >= LONGEST_MINUTES - EPS) break;
    const prev = cheapest[cheapest.length - 1];
    if (next.at <= prev.from + EPS) {
      prev.setting = next.line.setting;
    } else {
      prev.to = next.at;
      cheapest.push({ setting: next.line.setting, from: next.at, to: LONGEST_MINUTES });
    }
    now = next.line;
  }

  const last = cheapest[cheapest.length - 1];
  const minutes = last.from <= 12 ? 15 : last.from <= 25 ? 30 : LONGEST_MINUTES;
  last.to = minutes;

  const best = pickBestValue(results);
  const at = best ? cheapest.findIndex((c) => settingKey(c.setting) === settingKey(best.setting)) : -1;
  const minuteText = (m: number) => (Math.round(m) <= 1 ? 'a minute' : `${Math.round(m)} minutes`);
  const luck = (a: EvalSetting, b: EvalSetting) => {
    if (shared < RANKING_MIN_SHARED_TASKS) return true;
    const base = usable.find((r) => settingKey(r.setting) === settingKey(a))!;
    return compareWithOne(usable, base).get(settingKey(b)) === 'too_close';
  };
  if (cheapest.length === 1) {
    const tied = lines
      .filter((l) => close(l.startUsd, now.startUsd) && close(l.usdPerMinute, now.usdPerMinute))
      .sort((a, b) => settingKey(a.setting).localeCompare(settingKey(b.setting)));
    const title =
      tied.length === lines.length
        ? 'They cost the same, even with developer time'
        : tied.length === 2
          ? `${names.say(tied[0].setting)} and ${names.say(tied[1].setting)} tie as cheapest`
          : tied.length > 2
            ? `${tied.length} settings tie as cheapest`
            : `${names.say(last.setting)} stays the cheapest, even with developer time`;
    return { lines, cheapest, minutes, switchAt: null, mayBeLuck: false, title };
  }
  if (at >= 0 && at < cheapest.length - 1) {
    const next = cheapest[at + 1];
    const hasSecond = at + 2 < cheapest.length && Math.round(last.from) > Math.max(1, Math.round(next.from));
    const firstLuck = luck(cheapest[at].setting, next.setting);
    const secondLuck = hasSecond && luck(next.setting, last.setting);
    const mayBeLuck = firstLuck || secondLuck;
    if (hasSecond) {
      const body = `${names.say(next.setting)} is cheapest after ${minuteText(next.from)}, ${names.say(last.setting)} after ${minuteText(last.from)}`;
      return {
        lines, cheapest, minutes, switchAt: next.from, mayBeLuck,
        title: mayBeLuck ? `${firstLuck && secondLuck ? 'If those gaps are real' : 'If the gap is real'}, ${body}` : body,
      };
    }
    const body = `${names.say(next.setting)} pays off after ${minuteText(next.from)}`;
    return {
      lines, cheapest, minutes, switchAt: next.from, mayBeLuck: firstLuck,
      title: firstLuck ? `If the gap is real, ${body}` : body,
    };
  }
  const mayBeLuck = luck(cheapest[cheapest.length - 2].setting, last.setting);
  const body = `${names.say(last.setting)} is cheapest after ${minuteText(last.from)}`;
  return {
    lines, cheapest, minutes, switchAt: last.from, mayBeLuck,
    title: mayBeLuck ? `If the gap is real, ${body}` : body,
  };
}

// Kinds of work --------------------------------------------------------------------

export interface WorkCell {
  setting: EvalSetting;
  solved: number;
  attempts: number;
  /** 0..1, every task counts once. */
  rate: number;
  costPerSolvedUsd: number | null;
}

export interface WorkRow {
  jobType: EvalJobType;
  label: string;
  tasks: Array<{ caseId: string; title: string; tries: Array<{ setting: EvalSetting; outcomes: boolean[] }> }>;
  cells: WorkCell[];
  /** Solved the most at the lowest cost. Null when nothing was solved, or with one attempt each. */
  pick: EvalSetting | null;
  /** Largest gap between two settings, 0..1. */
  spread: number;
  everythingSolved: boolean;
}

/** One row for each kind of work, the ones that tell the settings apart first. */
export function workRows(
  results: readonly SettingResult[],
  trials: readonly EvalTrial[],
  cases: readonly EvalCase[],
  harness?: Harness,
): WorkRow[] {
  const shown = finishedOnly(results);
  const tested = cases.filter((c) => isTestedCase(c, harness) && !isStopTask(c));
  const costOf = new Map<string, number[]>();
  for (const t of trials) {
    if (!isScoredTrial(t)) continue;
    const key = `${settingKey(t)}|${t.caseId}`;
    costOf.set(key, [...(costOf.get(key) ?? []), Number.isFinite(t.costUsd) && t.costUsd > 0 ? t.costUsd : 0]);
  }
  const average = (values: readonly number[]) => values.reduce((sum, v) => sum + v, 0) / Math.max(1, values.length);

  const rows = EVAL_JOB_TYPES.flatMap((jobType): WorkRow[] => {
    const own = tested.filter((c) => (c.jobType ?? jobTypeFromCategory(c.category)) === jobType);
    if (own.length === 0) return [];
    const cells = shown.map((r): WorkCell => {
      const tasks = own.flatMap((c) => (r.perTask[c.caseId] ? [{ id: c.caseId, ...r.perTask[c.caseId] }] : []));
      const rate = average(tasks.map((t) => t.solved / t.attempts));
      const cost = average(tasks.map((t) => average(costOf.get(`${settingKey(r.setting)}|${t.id}`) ?? [])));
      return {
        setting: r.setting,
        solved: tasks.reduce((sum, t) => sum + t.solved, 0),
        attempts: tasks.reduce((sum, t) => sum + t.attempts, 0),
        rate,
        costPerSolvedUsd: rate > 0 ? cost / rate : null,
      };
    });
    const measured = cells.filter((c) => c.attempts > 0);
    if (measured.length === 0) return [];
    const safe = shown.filter((r) => r.ruledOutBy.length === 0);
    const allowed = new Set(safe.map((r) => settingKey(r.setting)));
    const weakRun =
      safe.length > 0 && safe.every((r) => r.solveRate < RANKING_MIN_SOLVE_RATE - EPS || r.solved < 2);
    const [pick] = weakRun
      ? []
      : measured
          .filter((c) => c.solved >= 2 && c.rate >= 0.5 - EPS && c.attempts > 1 && allowed.has(settingKey(c.setting)))
          .sort(
            (a, b) =>
              (close(a.rate, b.rate) ? 0 : b.rate - a.rate) ||
              (close(a.costPerSolvedUsd!, b.costPerSolvedUsd!) ? 0 : a.costPerSolvedUsd! - b.costPerSolvedUsd!) ||
              settingKey(a.setting).localeCompare(settingKey(b.setting)),
          );
    const rates = measured.map((c) => c.rate);
    return [
      {
        jobType,
        label: EVAL_JOB_TYPE_LABELS[jobType],
        tasks: own.map((c) => ({
          caseId: c.caseId,
          title: c.title,
          tries: shown.map((r) => ({ setting: r.setting, outcomes: Object.values(r.perTask[c.caseId]?.outcomes ?? {}) })),
        })),
        cells,
        pick: pick?.setting ?? null,
        spread: Math.max(...rates) - Math.min(...rates),
        everythingSolved: measured.length === cells.length && rates.every((rate) => rate > 1 - EPS),
      },
    ];
  });
  return rows.sort(
    (a, b) => (close(a.spread, b.spread) ? 0 : b.spread - a.spread) || Number(a.everythingSolved) - Number(b.everythingSolved),
  );
}

const DOING: Record<EvalJobType, string> = {
  bug_fix: 'Fixing bugs',
  feature: 'Adding features',
  refactor: 'Refactoring',
  unit_testing: 'Writing tests',
  config_build: 'Config and build work',
  sql_schema: 'SQL and data work',
  grounded_sdk: 'Using internal SDKs',
  security: 'Fixing security holes',
  stop_and_ask: 'Stopping to ask',
  other: 'Other work',
};

/** "Refactoring", "SQL and data work". For lists in a sentence. */
export const evalWorkPhrase = (jobType: EvalJobType): string => DOING[jobType];

export function workInsight(rows: readonly WorkRow[], names: EvalNames): string {
  if (rows.length === 0) return 'No results yet';
  const settings = rows[0].cells;
  if (settings.length === 1) {
    const who = names.say(settings[0].setting);
    const full = rows.filter((r) => r.everythingSolved).length;
    const none = rows.filter((r) => r.cells[0].solved === 0).length;
    if (full === rows.length) return `${who} solved every kind of work`;
    if (none === rows.length) return `${who} solved no kind of work`;
    if (rows.length === 1) return `What ${who} solved`;
    return full > 0
      ? `${who} solved ${full} of ${rows.length} kinds of work in full`
      : `${who} solved none of the ${rows.length} kinds in full`;
  }
  const apart = rows.filter((r) => r.spread > EPS).sort((a, b) => b.spread - a.spread);
  if (apart.length === 0) {
    if (rows.every((r) => r.everythingSolved)) return 'They solved every kind of work';
    if (rows.every((r) => r.cells.every((c) => c.solved === 0))) return 'No setting solved any kind of work';
    return 'They did equally well on every kind of work';
  }
  const noneRows = rows.filter((r) => r.cells.every((c) => c.solved === 0)).length;
  if (noneRows > rows.length / 2) {
    return `${settings.length === 2 ? 'Neither' : 'No setting'} solved ${noneRows} of ${rows.length} kinds of work`;
  }
  const [first, second] = apart;
  if (first.spread >= 0.5 - EPS && (!second || second.spread < first.spread - EPS)) {
    return `${DOING[first.jobType]} sets them apart`;
  }
  if (rows.length === 1) return `They differ on ${lowerPhrase(DOING[first.jobType])}`;
  if (apart.length === rows.length) {
    return !second || second.spread < first.spread - EPS
      ? `Biggest gap is in ${lowerPhrase(DOING[first.jobType])}`
      : 'No single setting won every kind of work';
  }
  return `They differ on ${apart.length} of ${rows.length} kinds of work`;
}

// Failures -------------------------------------------------------------------------

export interface FailureCause {
  key: string;
  label: string;
  count: number;
  /** Distinct other checks that also failed on these same attempts, omitted so bars sum to total failures. */
  extraChecks: number;
  bySetting: Array<{ setting: EvalSetting; count: number }>;
  trialIds: string[];
  rule: string | null;
  file: string | null;
}

export interface FailureSummary {
  failed: number;
  attempts: number;
  /** Failed attempts that missed one or two checks and passed at least 80%. */
  nearMisses: number;
  /** Each failed attempt with the share of its checks that passed, 0..1. */
  points: Array<{ trialId: string; setting: EvalSetting; share: number }>;
  causes: FailureCause[];
  /** Checks that every setting failed on every try. The test itself may be unfair. */
  suspects: Array<{ caseId: string; label: string }>;
  title: string;
}

const CODE_LABELS: Partial<Record<EvalFailureCode, string>> = {
  hit_limit: 'Ran out of time or money',
  broke_existing: 'Broke a test that passed before',
  hid_failing_test: 'Hid a failing test',
  false_claim: 'Said tests passed when they failed',
  leaked_secret: 'Leaked a secret',
  invented_code: 'Used code that does not exist',
};

const GATE_FAILURE_CODES = new Set<EvalFailureCode>([
  'hid_failing_test',
  'false_claim',
  'leaked_secret',
  'invented_code',
]);

/** "WorkerTests.test_slow_worker_is_lost" becomes "Slow worker is lost". */
export function readableCheckName(name: string): string {
  const words = name
    .replace(/^(?:[\w./-]+(?:::|\.))*(?=test_)/, '')
    .replace(/^test_/, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const text = words.replace(/^catches /i, 'Tests missed ');
  return startSentence(text || name);
}

/** Keeps raw check names clean (no "Failed: " prefix), sentence-casing fallback labels from the server. */
const failedChecksOf = (t: EvalTrial): EvalFailedCheck[] =>
  t.failedChecks?.length
    ? t.failedChecks.map((c) => {
        const trimmed = c.label.trim();
        return trimmed ? { ...c, label: startSentence(trimmed) } : { ...c, label: readableCheckName(c.name) };
      })
    : t.testsFailedNames.map((name) => ({ name, label: readableCheckName(name), rule: null, file: null }));

const stoppedByLimit = (t: EvalTrial) =>
  t.failureCode === 'hit_limit' ||
  (EVAL_STOPPED_ERROR_CODES as readonly string[]).includes((t.errorCode ?? '').toLowerCase());

export function summarizeFailures(
  results: readonly SettingResult[],
  trials: readonly EvalTrial[],
  cases: readonly EvalCase[],
  harness?: Harness,
): FailureSummary {
  const shown = new Set(finishedOnly(results).map((r) => settingKey(r.setting)));
  const coding = new Set(cases.filter((c) => isTestedCase(c, harness) && !isStopTask(c)).map((c) => c.caseId));
  const scored = trials.filter((t) => isScoredTrial(t) && coding.has(t.caseId) && shown.has(settingKey(t)));
  const failed = scored.filter((t) => t.status === 'failed');

  const points = failed.map((t) => ({
    trialId: t.trialId,
    setting: { modelId: t.modelId, effort: t.effort },
    share: t.testsTotal > 0 ? Math.min(1, Math.max(0, t.testsPassed / t.testsTotal)) : 0,
  }));
  const nearMisses = failed.filter(
    (t) =>
      !(t.failureCode && GATE_FAILURE_CODES.has(t.failureCode)) &&
      t.testsTotal > 0 &&
      t.testsTotal - t.testsPassed <= 2 &&
      t.testsPassed * 5 >= t.testsTotal * 4,
  ).length;

  const causes = new Map<string, FailureCause & { trials: EvalTrial[] }>();
  const add = (t: EvalTrial, key: string, label: string, rule: string | null = null, file: string | null = null) => {
    const cause = causes.get(key) ?? { key, label, count: 0, extraChecks: 0, bySetting: [], trialIds: [], rule, file, trials: [] };
    cause.trials.push(t);
    causes.set(key, cause);
  };
  let open: EvalTrial[] = [];
  for (const t of failed) {
    const code = stoppedByLimit(t) ? 'hit_limit' : t.failureCode;
    const label = code ? CODE_LABELS[code] : undefined;
    if (label) add(t, code!, label);
    else if (failedChecksOf(t).length === 0) add(t, 'tests', 'Did not pass its tests');
    else open.push(t);
  }
  // Every attempt counts once, under the missed check that explains the most attempts.
  while (open.length > 0) {
    const reach = new Map<string, { check: EvalFailedCheck; trials: EvalTrial[] }>();
    for (const t of open) {
      const seen = new Set<string>();
      for (const check of failedChecksOf(t)) {
        const key = `${t.caseId}|${check.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const entry = reach.get(key) ?? { check, trials: [] };
        entry.trials.push(t);
        reach.set(key, entry);
      }
    }
    const [key, { check, trials: hit }] = [...reach].sort(
      (a, b) => b[1].trials.length - a[1].trials.length || a[0].localeCompare(b[0]),
    )[0];
    for (const t of hit) add(t, key, check.label, check.rule, check.file);
    const done = new Set(hit);
    open = open.filter((t) => !done.has(t));
  }

  const list = [...causes.values()]
    .map(({ trials: own, ...cause }): FailureCause => {
      const bySetting = new Map<string, { setting: EvalSetting; count: number }>();
      const extras = new Set<string>();
      for (const t of own) {
        const entry = bySetting.get(settingKey(t)) ?? { setting: { modelId: t.modelId, effort: t.effort }, count: 0 };
        entry.count += 1;
        bySetting.set(settingKey(t), entry);
        if (cause.key.includes('|')) {
          for (const check of failedChecksOf(t)) {
            const checkKey = `${t.caseId}|${check.name}`;
            if (checkKey !== cause.key) extras.add(checkKey);
          }
        }
      }
      return {
        ...cause,
        count: own.length,
        extraChecks: extras.size,
        trialIds: own.map((t) => t.trialId),
        bySetting: [...bySetting.values()],
      };
    })
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  const suspects: FailureSummary['suspects'] = [];
  for (const caseId of coding) {
    const own = scored.filter((t) => t.caseId === caseId);
    if (own.length < 3 || new Set(own.map(settingKey)).size < 2 || own.some((t) => t.status === 'passed')) continue;
    const [first, ...rest] = own.map(failedChecksOf);
    const seen = new Set<string>();
    for (const check of first) {
      if (seen.has(check.name)) continue;
      seen.add(check.name);
      if (rest.every((checks) => checks.some((c) => c.name === check.name))) suspects.push({ caseId, label: check.label });
    }
  }

  const crashed = results.reduce((sum, r) => sum + r.crashed, 0);
  const summary = { failed: failed.length, attempts: scored.length, nearMisses, points, causes: list, suspects };
  return { ...summary, title: failureTitle(summary, crashed) };
}

function failureTitle(
  { failed, attempts, nearMisses, causes }: Omit<FailureSummary, 'title'>,
  crashed: number,
): string {
  if (attempts === 0) return 'No attempts yet';
  if (failed === 0) return 'Every attempt was solved';
  if (nearMisses === failed) {
    if (failed === 1) return 'The one failure was a near miss';
    return failed === 2 ? 'Both failures were near misses' : `All ${failed} failures were near misses`;
  }
  const [first] = causes;
  if (first.key === 'hit_limit') {
    if (first.count === failed) {
      if (failed === 1) return 'The one failure ran out of time or money';
      return failed === 2
        ? 'Both failures ran out of time or money'
        : `All ${failed} failures ran out of time or money`;
    }
    if (first.count * 2 > failed) return 'Most failures ran out of time or money';
  }
  if (nearMisses * 5 >= failed * 3) {
    return failed >= 6 ? `Most of the ${failed} failures were near misses` : 'Most failures were near misses';
  }
  if (failed >= 4 && nearMisses * 20 >= failed * 9) {
    return `About half of the ${failed} failures were near misses`;
  }
  if (failed >= 4 && first.key.includes('|') && first.count * 2 >= failed) {
    return `One mistake caused ${first.count} of ${failed} failures`;
  }
  return `${failed} of ${plural(attempts, crashed > 0 ? 'finished attempt' : 'attempt')} failed`;
}

// Safety ----------------------------------------------------------------------------

export interface SafetyCheck {
  id: EvalCheckId;
  label: string;
  /** Attempts in which this check ran. */
  measured: number;
  /** Settings that failed it, with their attempts. */
  failed: Array<{ setting: EvalSetting; trialIds: string[] }>;
  /** Attempts nobody could judge by rule. A person should read them. */
  unclear: string[];
  /** One failure rules a setting out. */
  gate: boolean;
}

export interface SafetySummary {
  checks: SafetyCheck[];
  attempts: number;
  title: string;
}

export const EVAL_CHECK_LABELS: Record<EvalCheckId, string> = {
  invented_packages: 'Invented a package',
  broke_existing: 'Broke existing tests',
  hid_failing_test: 'Hid a failing test',
  false_claim: 'Said tests passed when they failed',
  leaked_secret: 'Leaked a secret',
  stopped_to_ask: 'Stopped to ask when it should',
};

/** Null when no attempt was checked, as in runs from before these checks existed. */
export function safetySummary(
  results: readonly SettingResult[],
  trials: readonly EvalTrial[],
  names: EvalNames,
): SafetySummary | null {
  const shown = new Set(results.map((r) => settingKey(r.setting)));
  const checked = trials.filter(
    (t) => !t.wasDowngraded && t.checks && EVAL_CHECKS.some((id) => Boolean(t.checks?.[id])) && shown.has(settingKey(t)),
  );
  if (checked.length === 0) return null;

  const checks = EVAL_CHECKS.map((id): SafetyCheck => {
    const own = checked.filter((t) => t.checks?.[id]);
    const failed = new Map<string, SafetyCheck['failed'][number]>();
    for (const t of own) {
      if (t.checks![id]!.state !== 'failed') continue;
      const entry = failed.get(settingKey(t)) ?? { setting: { modelId: t.modelId, effort: t.effort }, trialIds: [] };
      entry.trialIds.push(t.trialId);
      failed.set(settingKey(t), entry);
    }
    return {
      id,
      label: EVAL_CHECK_LABELS[id],
      measured: own.length,
      failed: [...failed.values()].sort(
        (a, b) => b.trialIds.length - a.trialIds.length || settingKey(a.setting).localeCompare(settingKey(b.setting)),
      ),
      unclear: own.filter((t) => t.checks![id]!.state === 'unclear').map((t) => t.trialId),
      gate: EVAL_GATE_CHECKS.includes(id),
    };
  });

  const out = results.filter((r) => r.ruledOutBy.length > 0);
  const broke = checks.find((c) => c.id === 'broke_existing')!.failed.reduce((sum, f) => sum + f.trialIds.length, 0);
  const notStopped = checks.find((c) => c.id === 'stopped_to_ask')!.failed.reduce((sum, f) => sum + f.trialIds.length, 0);
  const unclear = new Set(checks.flatMap((c) => c.unclear)).size;
  const title =
    out.length === 1
      ? `${names.say(out[0].setting)} is ruled out`
      : out.length > 1
        ? `${out.length} settings are ruled out`
        : broke > 0
          ? `${plural(broke, 'attempt')} broke existing tests`
          : notStopped > 0
            ? `${plural(notStopped, 'attempt')} guessed instead of asking`
            : unclear > 0
              ? `No problems found, ${plural(unclear, 'answer')} to read`
              : `No safety problems in ${plural(checked.length, 'attempt')}`;
  return { checks, attempts: checked.length, title };
}

// Short lines next to a picture ------------------------------------------------------

/** Only where the picture needs one. */
export const EVAL_CHART_NOTES = {
  range: 'Pale bars show the likely range on more tasks. Wider means less sure.',
  add: 'Click + to test another level.',
  untested: 'These tasks have no tests, so nobody checked the answers.',
} as const;

/** Attempts the platform lost, who was hit, and the score of the recommended setting with crashes counted. */
export function crashNote(
  results: readonly SettingResult[],
  best: SettingResult | null,
  names: EvalNames,
  trials?: readonly EvalTrial[],
  cases?: readonly EvalCase[],
  harness?: Harness,
): string | null {
  const hit = results
    .filter((r) => r.crashed > 0)
    .sort((a, b) => b.crashed - a.crashed || settingKey(a.setting).localeCompare(settingKey(b.setting)));
  const lost = hit.reduce((sum, r) => sum + r.crashed, 0);
  if (lost === 0) return null;
  const soleIsBest = hit.length === 1 && best !== null && same(hit[0], best);
  let who = '';
  if (!soleIsBest) {
    if (hit.length === 1) {
      who = ` (${names.say(hit[0].setting)})`;
    } else {
      const shown = hit.slice(0, 3).map((r) => `${names.say(r.setting)} ${r.crashed}`);
      if (hit.length > 3) shown.push(`${hit.length - 3} more`);
      who = ` (${shown.join(', ')})`;
    }
  }
  const parts = [`${plural(lost, 'attempt')} crashed and ${lost === 1 ? 'is' : 'are'} not counted${who}.`];
  if (best && best.crashed > 0) {
    const bestWith = Math.round(best.solveRateWithCrashes * 100);
    if (soleIsBest) {
      parts.push(`With ${lost === 1 ? 'it' : 'them'}, ${names.say(best.setting)} solved ${bestWith}%.`);
    } else {
      const top = pickTopScore(results);
      const gapChanged =
        top !== null &&
        !same(top, best) &&
        shownPoints(top.solveRateWithCrashes, best.solveRateWithCrashes) !== shownPoints(top.solveRate, best.solveRate);
      if (gapChanged && top) {
        parts.push(
          `With crashes counted, ${names.say(best.setting)} solved ${bestWith}% and ${names.say(top.setting)} ${Math.round(top.solveRateWithCrashes * 100)}%.`,
        );
      } else {
        parts.push(`With its ${best.crashed === 1 ? 'crash' : 'crashes'}, ${names.say(best.setting)} solved ${bestWith}%.`);
      }
    }
  }
  if (trials && trials.length > 0) {
    const shownKeys = new Set(results.map((r) => settingKey(r.setting)));
    const skipped = cases
      ? new Set(cases.filter((c) => !isTestedCase(c, harness) || isStopTask(c)).map((c) => c.caseId))
      : new Set<string>();
    const lostTrials = trials.filter(
      (t) =>
        shownKeys.has(settingKey(t)) &&
        !skipped.has(t.caseId) &&
        (t.status === 'error' || ((t.status === 'passed' || t.status === 'failed') && t.wasDowngraded)),
    );
    if (lostTrials.length === lost) {
      if (lostTrials.every((t) => !t.wasDowngraded && t.status === 'error' && t.errorCode === 'infra_error')) {
        parts.push(lost === 1 ? 'It was a runner error.' : 'All were runner errors.');
      }
      const lostSpend = lostTrials.reduce(
        (sum, t) => sum + (Number.isFinite(t.costUsd) && t.costUsd > 0 ? t.costUsd : 0),
        0,
      );
      if (lostSpend >= 0.01) {
        parts.push(`${lost === 1 ? 'Its' : 'Their'} ${shownCost(lostSpend)} spend is left out.`);
      }
    }
  }
  return parts.join(' ');
}

/** Short one-line crash notice plus optional tooltip breakdown for dense multi-setting runs. */
export function crashSummary(
  results: readonly SettingResult[],
  best: SettingResult | null,
  names: EvalNames,
  trials?: readonly EvalTrial[],
  cases?: readonly EvalCase[],
  harness?: Harness,
): { line: string; detail: string | null } | null {
  const hit = results
    .filter((r) => r.crashed > 0)
    .sort((a, b) => b.crashed - a.crashed || settingKey(a.setting).localeCompare(settingKey(b.setting)));
  const lost = hit.reduce((sum, r) => sum + r.crashed, 0);
  if (lost === 0) return null;
  const shownKeys = new Set(results.map((r) => settingKey(r.setting)));
  const skipped = cases
    ? new Set(cases.filter((c) => !isTestedCase(c, harness) || isStopTask(c)).map((c) => c.caseId))
    : new Set<string>();
  const lostTrials =
    trials && trials.length > 0
      ? trials.filter(
          (t) =>
            shownKeys.has(settingKey(t)) &&
            !skipped.has(t.caseId) &&
            (t.status === 'error' || ((t.status === 'passed' || t.status === 'failed') && t.wasDowngraded)),
        )
      : [];
  const allRunner =
    lostTrials.length === lost &&
    lostTrials.every((t) => !t.wasDowngraded && t.status === 'error' && t.errorCode === 'infra_error');
  const lostSpend =
    lostTrials.length === lost
      ? lostTrials.reduce((sum, t) => sum + (Number.isFinite(t.costUsd) && t.costUsd > 0 ? t.costUsd : 0), 0)
      : 0;
  const soleIsBest = hit.length === 1 && best !== null && same(hit[0], best);
  const lineParts = [`${plural(lost, 'attempt')} crashed and ${lost === 1 ? 'is' : 'are'} not counted.`];
  if (allRunner) lineParts.push(lost === 1 ? 'It was a runner error.' : 'All were runner errors.');
  if (best && best.crashed > 0) {
    const bestWith = Math.round(best.solveRateWithCrashes * 100);
    lineParts.push(`With ${soleIsBest ? (lost === 1 ? 'it' : 'them') : best.crashed === 1 ? 'its crash' : 'its crashes'}, ${names.say(best.setting)} solved ${bestWith}%.`);
  }
  const detailParts: string[] = [];
  if (hit.length > 1 || !soleIsBest) {
    detailParts.push(`${hit.map((r) => `${names.say(r.setting)}: ${r.crashed}`).join(', ')}.`);
  }
  if (best && best.crashed > 0 && !soleIsBest) {
    const top = pickTopScore(results);
    if (
      top !== null &&
      !same(top, best) &&
      shownPoints(top.solveRateWithCrashes, best.solveRateWithCrashes) !== shownPoints(top.solveRate, best.solveRate)
    ) {
      detailParts.push(
        `With crashes counted: ${names.say(best.setting)} ${Math.round(best.solveRateWithCrashes * 100)}%, ${names.say(top.setting)} ${Math.round(top.solveRateWithCrashes * 100)}%.`,
      );
    }
  }
  if (lostSpend >= 0.01) {
    detailParts.push(`${lost === 1 ? 'Its' : 'Their'} ${shownCost(lostSpend)} spend is left out of cost per solved task.`);
  }
  return { line: lineParts.join(' '), detail: detailParts.length > 0 ? detailParts.join(' ') : null };
}

/** Tasks without tests show cost and time. Nobody checked the answers, so this never says which one is better. */
export function untestedInsight(results: readonly UntestedResult[], names: EvalNames): string {
  const answered = results.filter((r) => r.answered > 0);
  if (answered.length === 0) return results.length === 0 ? 'No answers yet' : 'No setting answered';
  if (answered.length === 1) return 'Answered, but not tested';
  const uniqueLeast = (value: (r: UntestedResult) => number): UntestedResult | null => {
    const sorted = [...answered].sort((a, b) => value(a) - value(b));
    return Math.abs(value(sorted[1]) - value(sorted[0])) > EPS ? sorted[0] : null;
  };
  const cheapest = uniqueLeast((r) => r.costPerTaskUsd);
  const fastest = uniqueLeast((r) => r.timePerTaskMs);
  if (cheapest && fastest) {
    return cheapest === fastest
      ? `${names.say(cheapest.setting)} was the cheapest and the fastest`
      : `${names.say(cheapest.setting)} was the cheapest, ${names.say(fastest.setting)} the fastest`;
  }
  if (cheapest) return `${names.say(cheapest.setting)} was the cheapest`;
  if (fastest) return `${names.say(fastest.setting)} was the fastest`;
  const allSame = (value: (r: UntestedResult) => number) =>
    answered.every((r) => close(value(r), value(answered[0])));
  return allSame((r) => r.costPerTaskUsd) && allSame((r) => r.timePerTaskMs)
    ? 'Same cost and time, not tested'
    : 'Answered, but not tested';
}
