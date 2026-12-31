/** The smallest and largest limits an admin can set for a model. */
export const MODEL_LIMIT_BOUNDS = {
  contextWindowTokens: { min: 1_000, max: 10_000_000 },
  maxOutputTokens: { min: 256, max: 1_000_000 },
} as const;

interface TokenLimits {
  contextWindowTokens?: number | null;
  maxOutputTokens?: number | null;
}

/**
 * The prompt needs more room than the answer, so the answer stays below half of the context.
 * gateway/otel_ingest.py cuts longer answers with the same rule.
 */
const longestAnswerFor = (contextWindowTokens: number) => Math.floor((contextWindowTokens - 1) / 2);

/** The token limits the gateway uses: what an admin set, else what it found. `null` = not known. */
export function effectiveModelLimits(set: TokenLimits, found?: TokenLimits | null) {
  const contextWindowTokens = set.contextWindowTokens ?? found?.contextWindowTokens ?? null;
  const maxOutputTokens = set.maxOutputTokens ?? found?.maxOutputTokens ?? null;
  return {
    contextWindowTokens,
    maxOutputTokens:
      contextWindowTokens === null || maxOutputTokens === null
        ? maxOutputTokens
        : Math.min(maxOutputTokens, longestAnswerFor(contextWindowTokens)),
  };
}

/**
 * Why the longest answer does not fit the context size. `null` when it does, or when one of them is not set.
 *
 * A change can carry only one of the two, so call this with the saved value filled in for the other.
 */
export function modelLimitsConflict({ contextWindowTokens, maxOutputTokens }: TokenLimits): string | null {
  if (contextWindowTokens == null || maxOutputTokens == null) return null;
  const longest = longestAnswerFor(contextWindowTokens);
  if (maxOutputTokens <= longest) return null;
  return `The longest answer must be less than half of the context size, so ${longest.toLocaleString('en-US')} tokens at most.`;
}
