/**
 * Zero-hardcode adaptive reasoning-effort pattern engine shared across
 * Control Plane API (`@agy/api`), Admin Console (`@agy/web`), Gateway, and clients.
 *
 * Maps any model (including future Gemini, Claude, GPT, Grok, OpenWeight, or custom
 * Model Garden endpoints) to canonical Antigravity reasoning effort levels without
 * maintaining a hardcoded per-model lookup table, while honoring explicit per-model
 * admin overrides (`effortLevels`).
 */

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

export const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

const EFFORT_LEVEL_SET: ReadonlySet<string> = new Set<string>(EFFORT_LEVELS);

const NON_REASONING_MODEL_RE =
  /(?:^|[-_./])(flash[-_]lite|haiku|mini|nano|embed|embedding|imagen|dall-e|image|audio|tts|whisper|moderation|rerank)(?:$|[-_./])/i;

const OPENAI_OR_XAI_MODEL_RE = /(?:^|[-_./])(gpt-|o[1-9]|grok)/i;

const GENERIC_REASONING_MODEL_RE =
  /(?:deepseek-r|qwq|thinking|reasoner|reasoning|(?:^|[-_./])r1(?:$|[-_./]))/i;

const FLASH_WORKHORSE_MODEL_RE = /(?:^|[-_./])(flash|hydrogen|helium|workhorse)(?:$|[-_./])/i;

const TRAILING_DESCRIPTIVE_OR_EFFORT_PAREN_RE =
  /\s*\((?:low|medium|high|x-?high|max|workhorse|balanced(?:\s+pro)?|frontier(?:\s+reasoning)?|deep\s+reasoning|reasoning|thinking|fast(?:\s+worker)?|economy|preview|public\s+preview|private\s+preview|experimental|beta)\)\s*$/i;

export interface EffortResolvableModel {
  modelId: string;
  provider?: string | null;
  tier?: string | null;
  supportsThinking?: boolean | null;
  effortLevels?: readonly EffortLevel[] | null;
}

export interface ExpandableModelInput extends EffortResolvableModel {
  displayName?: string | null;
  supportsThoughtCirculation?: boolean | null;
}

export interface ExpandedModelVariant {
  modelId: string;
  displayName: string;
  provider: string;
  baseModelId: string;
  effort?: EffortLevel;
  tier?: string;
  supportsThinking?: boolean;
  supportsThoughtCirculation?: boolean;
}

/**
 * Normalizes an arbitrary effort-level list into canonical ascending order
 * (`low`, `medium`, `high`, `xhigh`, `max`), deduplicated.
 *
 * - Returns `null` when `raw === null || raw === undefined` (or not an array),
 *   signaling "Auto — adaptive pattern".
 * - Returns `[]` when `raw` is an explicitly empty array (`[]`), signaling "Off / disabled".
 */
export function normalizeEffortLevels(raw: unknown): EffortLevel[] | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (!Array.isArray(raw)) {
    return null;
  }
  const valid = new Set<EffortLevel>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const lower = item.trim().toLowerCase();
    if (EFFORT_LEVEL_SET.has(lower)) {
      valid.add(lower as EffortLevel);
    }
  }
  return EFFORT_LEVELS.filter((level) => valid.has(level));
}

/**
 * Splits a trailing effort suffix (`-low`, `-medium`, `-high`, `-xhigh`, `-max`)
 * from a model ID, returning the canonical base model ID and parsed effort level.
 */
export function stripEffortSuffix(modelId: string): {
  baseModelId: string;
  effort: EffortLevel | null;
} {
  const trimmed = modelId.trim();
  const match = EFFORT_SUFFIX_RE.exec(trimmed);
  if (!match) {
    return { baseModelId: trimmed, effort: null };
  }
  return {
    baseModelId: trimmed.slice(0, -match[0].length),
    effort: match[1].toLowerCase() as EffortLevel,
  };
}

/**
 * Produces a clean base model display name suitable for appending `" (Low)"` .. `" (Max)"`
 * by stripping trailing descriptive parentheticals (e.g. `(Workhorse)`, `(Balanced Pro)`,
 * `(Frontier Reasoning)`, `(Fast)`, `(Preview)`) and existing effort parentheticals
 * (`(Low)`, `(Medium)`, `(High)`, `(XHigh)`, `(Max)`).
 */
export function cleanBaseModelDisplayName(
  displayName: string | undefined | null,
  modelId: string,
): string {
  const fallback = modelId.trim();
  const initial =
    typeof displayName === 'string' && displayName.trim().length > 0
      ? displayName.trim()
      : fallback;

  let cleaned = initial;
  while (TRAILING_DESCRIPTIVE_OR_EFFORT_PAREN_RE.test(cleaned)) {
    const next = cleaned.replace(TRAILING_DESCRIPTIVE_OR_EFFORT_PAREN_RE, '').trim();
    if (!next || next === cleaned) {
      break;
    }
    cleaned = next;
  }

  return cleaned || initial || modelId;
}

/**
 * Resolves the canonical reasoning effort levels for any model using adaptive
 * provider, tier, and thinking-capability patterns (zero hardcoded model-ID tables).
 *
 * Resolution order:
 * 1. Explicit `model.effortLevels` override (including `[]` to disable effort).
 * 2. Explicit effort-suffixed `modelId` (`-low`..`-max`) -> `[]` (never double-expand).
 * 3. Non-reasoning / utility exclusion (`supportsThinking === false`, `tier === 'flash_lite'`,
 *    or utility/lite/embedding/image/audio regex) -> `[]`.
 * 4. Provider & family adaptive patterns.
 */
export function resolveModelEffortLevels(model: EffortResolvableModel): EffortLevel[] {
  if (model.effortLevels !== undefined && model.effortLevels !== null) {
    return normalizeEffortLevels(model.effortLevels) ?? [];
  }

  const id = (model.modelId ?? '').trim();
  if (!id || EFFORT_SUFFIX_RE.test(id)) {
    return [];
  }

  const tier =
    typeof model.tier === 'string' ? model.tier.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';

  if (model.supportsThinking === false || tier === 'flash_lite' || NON_REASONING_MODEL_RE.test(id)) {
    return [];
  }

  const provider = typeof model.provider === 'string' ? model.provider.trim().toLowerCase() : '';

  if (provider === 'anthropic' || /claude/i.test(id)) {
    return ['low', 'medium', 'high', 'max'];
  }

  if (provider === 'google' || /gemini/i.test(id)) {
    if (tier === 'frontier' && !/(?:helium|neon|hydrogen)/i.test(id)) {
      return ['low', 'medium', 'high'];
    }
    return ['low', 'medium', 'high', 'xhigh'];
  }

  if (provider === 'openai' || provider === 'xai' || OPENAI_OR_XAI_MODEL_RE.test(id)) {
    return ['low', 'medium', 'high', 'xhigh'];
  }

  if (model.supportsThinking === true || GENERIC_REASONING_MODEL_RE.test(id)) {
    return ['low', 'medium', 'high'];
  }

  return [];
}

/**
 * Selects the recommended default variant ID for a base model given its resolved
 * effort levels and optional tier:
 * - Prefers `'medium'` for `flash` / workhorse models.
 * - Prefers `'high'` for `pro` / `frontier` models.
 * - Falls back to the first resolved level when the preferred level is absent,
 *   or returns `baseId` directly when fewer than 2 levels exist (no slider expansion).
 */
export function pickDefaultEffortVariant(
  baseId: string,
  levels: readonly EffortLevel[],
  tier?: string | null,
): string {
  const id = baseId.trim();
  const normalized = normalizeEffortLevels(levels) ?? [];
  if (!id || normalized.length < 2) {
    return id;
  }

  const normTier =
    typeof tier === 'string' ? tier.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
  const preferMedium =
    normTier === 'flash' ||
    normTier === 'flash_lite' ||
    (!normTier && FLASH_WORKHORSE_MODEL_RE.test(id));
  const preferHigh = normTier === 'pro' || normTier === 'frontier' || (!normTier && !preferMedium);

  let chosen: EffortLevel = normalized[0];
  if (preferMedium && normalized.includes('medium')) {
    chosen = 'medium';
  } else if (preferHigh && normalized.includes('high')) {
    chosen = 'high';
  }

  return `${id}-${chosen}`;
}

/**
 * Expands a list of models into Antigravity-native effort variants (`<base>-<effort>`).
 *
 * - When a model resolves to 2+ effort levels, emits one entry per level with
 *   `modelId: "${baseId}-${level}"`, `displayName: "${cleanBase} (${EFFORT_LABELS[level]})"`,
 *   `baseModelId: baseId`, and `effort: level` — never emitting a bare duplicate `baseId`.
 * - When a model resolves to 0 or 1 effort levels, emits a single clean entry for `baseId`.
 * - Deduplicates by `modelId` while preserving input order.
 */
export function expandModelsWithEffortVariants(
  models: readonly ExpandableModelInput[],
): ExpandedModelVariant[] {
  const seen = new Set<string>();
  const out: ExpandedModelVariant[] = [];

  for (const model of models) {
    const baseId = (model.modelId ?? '').trim();
    if (!baseId) continue;

    const provider =
      typeof model.provider === 'string' && model.provider.trim().length > 0
        ? model.provider.trim()
        : 'google';
    const tier =
      typeof model.tier === 'string' && model.tier.trim().length > 0
        ? model.tier.trim()
        : undefined;
    const levels = resolveModelEffortLevels(model);

    if (levels.length >= 2) {
      const cleanBase = cleanBaseModelDisplayName(model.displayName, baseId);
      for (const level of levels) {
        const variantId = `${baseId}-${level}`;
        if (seen.has(variantId)) continue;
        seen.add(variantId);

        const entry: ExpandedModelVariant = {
          modelId: variantId,
          displayName: `${cleanBase} (${EFFORT_LABELS[level]})`,
          provider,
          baseModelId: baseId,
          effort: level,
          supportsThinking: true,
        };
        if (tier !== undefined) {
          entry.tier = tier;
        }
        if (typeof model.supportsThoughtCirculation === 'boolean') {
          entry.supportsThoughtCirculation = model.supportsThoughtCirculation;
        }
        out.push(entry);
      }
      continue;
    }

    if (seen.has(baseId)) continue;
    seen.add(baseId);

    const { baseModelId: strippedBase, effort: existingEffort } = stripEffortSuffix(baseId);
    const displayName = existingEffort
      ? typeof model.displayName === 'string' && model.displayName.trim().length > 0
        ? `${cleanBaseModelDisplayName(model.displayName, strippedBase)} (${EFFORT_LABELS[existingEffort]})`
        : baseId
      : cleanBaseModelDisplayName(model.displayName, baseId);

    const entry: ExpandedModelVariant = {
      modelId: baseId,
      displayName,
      provider,
      baseModelId: strippedBase,
    };
    if (existingEffort !== null) {
      entry.effort = existingEffort;
    }
    if (tier !== undefined) {
      entry.tier = tier;
    }
    if (typeof model.supportsThinking === 'boolean') {
      entry.supportsThinking = model.supportsThinking;
    }
    if (typeof model.supportsThoughtCirculation === 'boolean') {
      entry.supportsThoughtCirculation = model.supportsThoughtCirculation;
    }
    out.push(entry);
  }

  return out;
}
