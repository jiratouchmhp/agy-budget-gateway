// Size limits for a result, and the cost arithmetic used to stop an attempt.

export const MAX_RESULT_FILES = 200;
export const MAX_FILE_CHARS = 250_000;
export const MAX_DIFF_CHARS = 400_000;
export const MAX_FINAL_TEXT_CHARS = 50_000;
export const MAX_ERROR_CHARS = 4000;
// The Gateway relay accepts 2 MiB. Leave room for the envelope.
export const MAX_RESULT_BYTES = 1_900_000;

export const emptyUsage = () => ({
  inputTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
});

/** `inputTokens` includes cached tokens. `outputTokens` leaves out thinking tokens. */
export function usageFromMetadata(meta) {
  const n = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  const inputTokens = n(meta?.promptTokenCount) + n(meta?.toolUsePromptTokenCount);
  return {
    inputTokens,
    cachedTokens: Math.min(inputTokens, n(meta?.cachedContentTokenCount)),
    outputTokens: n(meta?.candidatesTokenCount),
    thinkingTokens: n(meta?.thoughtsTokenCount),
  };
}

export function addUsage(a, b) {
  const sum = emptyUsage();
  for (const key of Object.keys(sum)) sum[key] = a[key] + b[key];
  return sum;
}

export function costUsd(usage, rates) {
  const thinkingRate = rates.thinkingOutputUsdPer1m || rates.outputUsdPer1m;
  return (
    ((usage.inputTokens - usage.cachedTokens) * rates.inputUsdPer1m +
      usage.cachedTokens * rates.cachedInputUsdPer1m +
      usage.outputTokens * rates.outputUsdPer1m +
      usage.thinkingTokens * thinkingRate) /
    1_000_000
  );
}

const isLong = (usage, rates) =>
  rates.longContextThreshold > 0 &&
  rates.longContextMultiplier > 1 &&
  usage.inputTokens > rates.longContextThreshold;

/**
 * What an attempt used. The `longContext...` counts are the part of the count before them that came
 * from very long requests, which some models charge more for. `uncounted...` are estimates for
 * calls that ended without a token count.
 */
export const emptySpending = () => ({
  usage: emptyUsage(),
  longContextUsage: emptyUsage(),
  uncountedUsage: emptyUsage(),
  uncountedLongContextUsage: emptyUsage(),
});

/** Adds one request. The surcharge depends on the size of that request, not of the attempt. */
export function addRequest(spending, usage, rates, { estimated = false } = {}) {
  const out = { ...spending };
  const [all, long] = estimated
    ? ['uncountedUsage', 'uncountedLongContextUsage']
    : ['usage', 'longContextUsage'];
  out[all] = addUsage(out[all], usage);
  if (isLong(usage, rates)) out[long] = addUsage(out[long], usage);
  return out;
}

export function spendingUsd(spending, rates) {
  const surcharge = Math.max(0, (rates.longContextMultiplier || 1) - 1);
  return (
    costUsd(spending.usage, rates) +
    costUsd(spending.uncountedUsage, rates) +
    surcharge * (costUsd(spending.longContextUsage, rates) + costUsd(spending.uncountedLongContextUsage, rates))
  );
}

export function clip(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, max - 16)}\n...[shortened]`;
}

const bodyBytes = (body) => Buffer.byteLength(JSON.stringify(body));

const fitOutcome = (outcome) =>
  outcome
    ? {
        ...outcome,
        failedNames: (outcome.failedNames ?? []).map((n) => String(n).slice(0, 300)).slice(0, 500),
      }
    : null;

const fitCheckRuns = (runs) =>
  runs
    ? {
        startingTests: fitOutcome(runs.startingTests),
        ownTests: fitOutcome(runs.ownTests),
        newlySkipped: (runs.newlySkipped ?? []).map((n) => String(n).slice(0, 300)).slice(0, 100),
      }
    : null;

/** Cuts a result down until the relay accepts it. Never touches the scores. */
export function fitResult(result, maxBytes = MAX_RESULT_BYTES) {
  const out = {
    ...result,
    diff: clip(result.diff, MAX_DIFF_CHARS),
    finalText: clip(result.finalText, MAX_FINAL_TEXT_CHARS),
    errorDetail: result.errorDetail ? clip(result.errorDetail, MAX_ERROR_CHARS) : null,
    files: result.files.filter((f) => f.content.length <= MAX_FILE_CHARS).slice(0, MAX_RESULT_FILES),
    tests: fitOutcome(result.tests),
    checkRuns: fitCheckRuns(result.checkRuns),
  };
  if (bodyBytes(out) > maxBytes) out.diff = clip(out.diff, 50_000);
  if (bodyBytes(out) > maxBytes) {
    // Keep as many files as fit, smallest first.
    let room = maxBytes - bodyBytes({ ...out, files: [] });
    out.files = [...out.files]
      .sort((a, b) => a.content.length - b.content.length)
      .filter((file) => (room -= bodyBytes(file) + 1) >= 0);
  }
  return out;
}
