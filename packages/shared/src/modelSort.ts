/**
 * Zero-hardcode model generation signature extractor and newest-first comparators
 * for Vertex AI Model Garden MaaS presets, Model Catalog entries, and Routing tables.
 *
 * Dynamically derives codename generations (e.g. `gemini-helium` -> `4.0` via
 * `gemini-4-helium`) from `MODEL_ALIAS_MAP` so no model names are hardcoded here.
 */

import { MODEL_ALIAS_MAP } from './pricing.js';
import type {
  ModelGardenEnablementStatus,
  ModelGardenLaunchStage,
  ModelLifecycleStatus,
  ModelProvider,
  ModelTier,
} from './types.js';

export type ModelGardenSortMode = 'newest' | 'active' | 'lowest_cost' | 'name';

export type CatalogSortMode = 'spend' | 'newest' | 'active' | 'lowest_cost' | 'name';

export interface ModelVersionSignature {
  /** Primary generation parsed as a decimal float (e.g. `4.7`, `4.2`, `5.6`, `4.0`; `0` when unversioned). */
  generation: number;
  /** Extracted release date score (`YYYYMMDD`, `YYYYMM00`, or `MMDD`; `0` when undated). */
  dateScore: number;
  /** Extracted numeric revision (`-002` -> `2`, trailing `-v2` -> `2`; `0` when absent). */
  rev: number;
  /** Explicit reasoning preference (`1` = reasoning/thinking, `-1` = non-reasoning, `0` = neutral). */
  reasoningRank: -1 | 0 | 1;
  /** True when `generation` was inherited dynamically via reverse lookup on `MODEL_ALIAS_MAP`. */
  resolvedViaAlias: boolean;
}

export interface ModelSortableBase {
  modelId: string;
  displayName?: string | null;
  provider?: ModelProvider | string | null;
  publisher?: string | null;
  publisherId?: string | null;
  versionId?: string | null;
  launchStage?: ModelGardenLaunchStage | string | null;
  tier?: ModelTier | string | null;
  inputUsdPer1m?: number | null;
  outputUsdPer1m?: number | null;
}

export interface ModelGardenSortable extends ModelSortableBase {
  upstreamModelId?: string | null;
  gcpEnablementStatus?: ModelGardenEnablementStatus | string | null;
  isActiveInCatalog?: boolean;
}

export interface CatalogModelSortable extends ModelSortableBase {
  enabled?: boolean;
  lifecycleStatus?: ModelLifecycleStatus | string | null;
}

export interface SortModelGardenOptions<T extends ModelGardenSortable = ModelGardenSortable> {
  /**
   * Optional predicate, Set of active IDs/upstream IDs, or Map of active catalog entries
   * used to prioritize already-active models in `mode: 'active'`.
   */
  isActiveInCatalog?:
    | ((preset: T) => boolean)
    | ReadonlySet<string>
    | ReadonlyMap<string, unknown>;
}

export type ModelSpendLookup =
  | ReadonlyMap<string, number>
  | ReadonlyMap<string, { spendUsd: number }>
  | undefined;

interface DirectSignature {
  normalizedSlug: string;
  cleanedStem: string;
  generation: number;
  dateScore: number;
  rev: number;
  reasoningRank: -1 | 0 | 1;
}

interface PublisherSortContext {
  genRankByPublisherAndGen: Map<string, Map<number, number>>;
  publisherCounts: Map<string, number>;
}

const LAUNCH_STAGE_RANK: Record<string, number> = {
  GA: 3,
  PUBLIC_PREVIEW: 2,
  PRIVATE_PREVIEW: 1,
  EXPERIMENTAL: 1,
  UNKNOWN: 0,
};

const TIER_RANK: Record<string, number> = {
  frontier: 4,
  pro: 3,
  flash: 2,
  flash_lite: 1,
};

const NEEDS_ENABLEMENT_STATUSES: ReadonlySet<string> = new Set([
  'needs_data_sharing',
  'needs_eula',
  'needs_partner_service',
]);

function collapseSeparators(input: string): string {
  return input.replace(/[-_]{2,}/g, '-').replace(/^[-_]+|[-_]+$/g, '');
}

function detectReasoningRank(text: string): -1 | 0 | 1 {
  const lower = text.toLowerCase();
  if (/(?:^|[-_\s])non[-_\s]?(?:reasoning|thinking)(?=$|[-_\s])/i.test(lower)) {
    return -1;
  }
  if (/(?:^|[-_\s])(?:reasoning|thinking)(?=$|[-_\s])/i.test(lower)) {
    return 1;
  }
  return 0;
}

function normalizeModelSlugAndInlineVersion(rawModelId: string): {
  slug: string;
  inlineVersion: string | null;
} {
  let working = rawModelId.trim();
  if (!working) return { slug: '', inlineVersion: null };

  const modelsIdx = working.lastIndexOf('/models/');
  if (modelsIdx !== -1) {
    working = working.slice(modelsIdx + '/models/'.length);
  } else {
    const slashIdx = working.lastIndexOf('/');
    if (slashIdx !== -1) {
      working = working.slice(slashIdx + 1);
    }
  }

  let inlineVersion: string | null = null;
  const atIdx = working.indexOf('@');
  if (atIdx !== -1) {
    inlineVersion = working.slice(atIdx + 1).trim() || null;
    working = working.slice(0, atIdx);
  }

  const slug = working.trim().toLowerCase().replace(/[-_]maas$/i, '');
  return { slug, inlineVersion };
}

function extractAndStripDates(input: string): { cleaned: string; dateScore: number } {
  let s = input;
  let dateScore = 0;

  const bump = (score: number) => {
    if (score > dateScore) dateScore = score;
  };

  // 1. YYYYMMDD (2020..2039)
  s = s.replace(
    /(^|[-_])(20[23]\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?=$|[-_])/g,
    (_, sep: string, yyyy: string, mm: string, dd: string) => {
      bump(Number(yyyy) * 10_000 + Number(mm) * 100 + Number(dd));
      return sep;
    },
  );

  // 2. YYYY-MM-DD (2020..2039)
  s = s.replace(
    /(^|[-_])(20[23]\d)[-_](0[1-9]|1[0-2])[-_](0[1-9]|[12]\d|3[01])(?=$|[-_])/g,
    (_, sep: string, yyyy: string, mm: string, dd: string) => {
      bump(Number(yyyy) * 10_000 + Number(mm) * 100 + Number(dd));
      return sep;
    },
  );

  // 3. MM-YYYY (01..12, 2020..2039)
  s = s.replace(
    /(^|[-_])(0[1-9]|1[0-2])[-_](20[23]\d)(?=$|[-_])/g,
    (_, sep: string, mm: string, yyyy: string) => {
      bump(Number(yyyy) * 10_000 + Number(mm) * 100);
      return sep;
    },
  );

  // 4. YYYY-MM (2020..2039, 01..12)
  s = s.replace(
    /(^|[-_])(20[23]\d)[-_](0[1-9]|1[0-2])(?=$|[-_])/g,
    (_, sep: string, yyyy: string, mm: string) => {
      bump(Number(yyyy) * 10_000 + Number(mm) * 100);
      return sep;
    },
  );

  // 5. YYMM (YY in 23..39, MM in 01..12; disjoint from MMDD where MM is 01..12)
  s = s.replace(
    /(^|[-_])(2[3-9]|3\d)(0[1-9]|1[0-2])(?=$|[-_])/g,
    (_, sep: string, yy: string, mm: string) => {
      bump((2000 + Number(yy)) * 10_000 + Number(mm) * 100);
      return sep;
    },
  );

  // 6a. MM-DD with leading-zero month (01..09) so version pairs like 5-6 or 4-20 are never eaten
  s = s.replace(
    /(^|[-_])(0[1-9])-(0[1-9]|[12]\d|3[01])(?=$|[-_])/g,
    (_, sep: string, mm: string, dd: string) => {
      bump(Number(mm) * 100 + Number(dd));
      return sep;
    },
  );

  // 6b. 10..12 MM-DD immediately following preview/exp marker (e.g. preview-11-20)
  s = s.replace(
    /(^|[-_])(preview|exp|experimental)[-_](1[0-2])-(0[1-9]|[12]\d|3[01])(?=$|[-_])/g,
    (_, sep: string, tag: string, mm: string, dd: string) => {
      bump(Number(mm) * 100 + Number(dd));
      return `${sep}${tag}`;
    },
  );

  // 7. MMDD (MM in 01..12, DD in 01..31; e.g. deepseek-r1-0528, deepseek-v3-0324)
  s = s.replace(
    /(^|[-_])(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?=$|[-_])/g,
    (_, sep: string, mm: string, dd: string) => {
      bump(Number(mm) * 100 + Number(dd));
      return sep;
    },
  );

  return { cleaned: collapseSeparators(s), dateScore };
}

function stripParameterAndMoeTokens(input: string): string {
  let s = input;
  const paramRe =
    /(^|[-_])(?:\d+x\d+(?:\.\d+)?[bm]|[ae]\d+(?:\.\d+)?[bm]|\d+(?:\.\d+)?[bm]|\d+e|\d+k)(?=$|[-_])/gi;
  for (;;) {
    const next = s.replace(paramRe, '$1');
    if (next === s) break;
    s = next;
  }
  return collapseSeparators(s);
}

function extractAndStripRevisions(input: string): { cleaned: string; rev: number } {
  let s = input;
  let rev = 0;

  // Zero-padded 3-digit revisions like -001, -002 (never strips single-digit minor like -0)
  s = s.replace(/(^|[-_])(0\d{2})(?=$|[-_])/g, (_, sep: string, num: string) => {
    const parsed = Number.parseInt(num, 10);
    if (Number.isFinite(parsed) && parsed > rev) {
      rev = parsed;
    }
    return sep;
  });
  s = collapseSeparators(s);

  // Trailing -v<N> revision ONLY when an earlier digit already exists (e.g. claude-3-5-sonnet-v2)
  const trailingRevMatch = /^(.+?\d.*?)[-_]v(\d+)$/i.exec(s);
  if (trailingRevMatch) {
    const parsed = Number.parseInt(trailingRevMatch[2], 10);
    if (Number.isFinite(parsed) && parsed > rev) {
      rev = parsed;
    }
    s = collapseSeparators(trailingRevMatch[1]);
  }

  return { cleaned: s, rev };
}

function parseVersionIdMetadata(rawVersion: string | null | undefined): {
  dateScore: number;
  rev: number;
} {
  if (!rawVersion) return { dateScore: 0, rev: 0 };
  const trimmed = rawVersion.trim().toLowerCase();
  if (!trimmed || trimmed === 'default' || trimmed === 'latest') {
    return { dateScore: 0, rev: 0 };
  }

  const { cleaned, dateScore } = extractAndStripDates(trimmed);
  let rev = 0;

  if (cleaned) {
    const numMatch = /^(?:v)?0*(\d{1,3})$/i.exec(cleaned);
    if (numMatch) {
      rev = Number.parseInt(numMatch[1], 10) || 0;
    } else {
      rev = extractAndStripRevisions(cleaned).rev;
    }
  }

  return { dateScore, rev };
}

function parseGenerationFloat(cleaned: string): number {
  if (!cleaned) return 0;

  // Special OpenAI generations: gpt-4o -> 4.02, o4 -> 4.05, o3 -> 3.05, o1 -> 1.05
  const gptOMatch = /(?:^|[-_])gpt[-_]?(\d{1,2})o(?=$|[-_])/i.exec(cleaned);
  if (gptOMatch) {
    return Number(gptOMatch[1]) + 0.02;
  }

  const oSeriesMatch = /(?:^|[-_])o(\d{1,2})(?=$|[-_])/i.exec(cleaned);
  if (oSeriesMatch) {
    return Number(oSeriesMatch[1]) + 0.05;
  }

  // Dotted major.minor(.patch) as decimal float (e.g. grok-4.20 -> 4.2, deepseek-v4.1 -> 4.1)
  const dottedBoundary =
    /(?:^|[-_])(?:[vrmk])?(\d{1,2})\.(\d{1,2})(?:\.(\d{1,2}))?(?=$|[-_])/i.exec(cleaned);
  if (dottedBoundary) {
    return Number(`${dottedBoundary[1]}.${dottedBoundary[2]}${dottedBoundary[3] ?? ''}`);
  }

  const dottedAttached =
    /[a-z](\d{1,2})\.(\d{1,2})(?:\.(\d{1,2}))?(?=$|[-_])/i.exec(cleaned);
  if (dottedAttached) {
    return Number(`${dottedAttached[1]}.${dottedAttached[2]}${dottedAttached[3] ?? ''}`);
  }

  // Hyphenated major-minor as decimal float (e.g. claude-opus-5-6 -> 5.6, grok-4-20 -> 4.2)
  const hyphenBoundary = /(?:^|[-_])(?:[vrmk])?(\d{1,2})-(\d{1,2})(?=$|[-_])/i.exec(cleaned);
  if (hyphenBoundary) {
    return Number(`${hyphenBoundary[1]}.${hyphenBoundary[2]}`);
  }

  const hyphenAttached = /[a-z](\d{1,2})-(\d{1,2})(?=$|[-_])/i.exec(cleaned);
  if (hyphenAttached) {
    return Number(`${hyphenAttached[1]}.${hyphenAttached[2]}`);
  }

  // Single integer generation (e.g. gemini-4-argon -> 4.0, mistral-medium-3 -> 3.0, r1 -> 1.0)
  const singleBoundary = /(?:^|[-_])(?:[vrmk])?(\d{1,2})(?=$|[-_])/i.exec(cleaned);
  if (singleBoundary) {
    return Number(singleBoundary[1]);
  }

  const singleAttached = /[a-z]+(\d{1,2})(?=$|[-_])/i.exec(cleaned);
  if (singleAttached) {
    return Number(singleAttached[1]);
  }

  return 0;
}

function extractDirectSignature(
  modelId: string,
  versionId?: string | null,
): DirectSignature {
  const { slug, inlineVersion } = normalizeModelSlugAndInlineVersion(modelId);
  if (!slug) {
    return {
      normalizedSlug: '',
      cleanedStem: '',
      generation: 0,
      dateScore: 0,
      rev: 0,
      reasoningRank: 0,
    };
  }

  const reasoningRank = detectReasoningRank(slug);
  const { cleaned: withoutDates, dateScore: slugDateScore } = extractAndStripDates(slug);
  const withoutParams = stripParameterAndMoeTokens(withoutDates);
  const { cleaned: cleanedStem, rev: slugRev } = extractAndStripRevisions(withoutParams);

  const inlineMeta = parseVersionIdMetadata(inlineVersion);
  const explicitMeta = parseVersionIdMetadata(versionId);

  const dateScore = Math.max(slugDateScore, inlineMeta.dateScore, explicitMeta.dateScore);
  const rev = Math.max(slugRev, inlineMeta.rev, explicitMeta.rev);
  const generation = parseGenerationFloat(cleanedStem);

  return {
    normalizedSlug: slug,
    cleanedStem,
    generation,
    dateScore,
    rev,
    reasoningRank,
  };
}

/**
 * Dynamically builds a reverse index from `MODEL_ALIAS_MAP` so codename slugs
 * without digits (e.g. `gemini-helium`) automatically inherit their generation
 * from versioned alias keys (e.g. `gemini-4-helium` -> `4.0`).
 */
function buildReverseAliasGenerationIndex(
  aliasMap: Record<string, string>,
): Map<string, number> {
  const index = new Map<string, number>();
  for (const [aliasKey, targetId] of Object.entries(aliasMap)) {
    const aliasGen = extractDirectSignature(aliasKey).generation;
    if (aliasGen <= 0) continue;
    const { slug: targetSlug } = normalizeModelSlugAndInlineVersion(targetId);
    if (!targetSlug) continue;
    const prev = index.get(targetSlug) ?? 0;
    if (aliasGen > prev) {
      index.set(targetSlug, aliasGen);
    }
  }
  return index;
}

const REVERSE_ALIAS_GENERATION_INDEX = buildReverseAliasGenerationIndex(MODEL_ALIAS_MAP);

/**
 * Extracts a structured generation, date, revision, and reasoning signature from any
 * model identifier (and optional Vertex AI `versionId`) without hardcoded model lists.
 */
export function extractModelVersionSignature(
  modelId: string,
  versionId?: string | null,
): ModelVersionSignature {
  const direct = extractDirectSignature(modelId, versionId);
  let generation = direct.generation;
  let resolvedViaAlias = false;

  if (generation === 0 && direct.normalizedSlug) {
    const inherited =
      REVERSE_ALIAS_GENERATION_INDEX.get(direct.normalizedSlug) ??
      REVERSE_ALIAS_GENERATION_INDEX.get(direct.cleanedStem);
    if (inherited !== undefined && inherited > 0) {
      generation = inherited;
      resolvedViaAlias = true;
    }
  }

  return {
    generation,
    dateScore: direct.dateScore,
    rev: direct.rev,
    reasoningRank: direct.reasoningRank,
    resolvedViaAlias,
  };
}

function resolvePublisherKey(item: ModelSortableBase): string {
  const pub = (item.publisher ?? item.publisherId ?? '').trim().toLowerCase();
  if (pub) return pub;
  return (item.provider ?? '').trim().toLowerCase() || 'unknown';
}

function launchStageScore(stage: string | null | undefined): number {
  if (!stage) return 0;
  return LAUNCH_STAGE_RANK[stage.trim().toUpperCase()] ?? 0;
}

function tierScore(tier: string | null | undefined): number {
  if (!tier) return 0;
  return TIER_RANK[tier.trim().toLowerCase()] ?? 0;
}

function effectiveReasoningRank(
  sig: ModelVersionSignature,
  displayName?: string | null,
): -1 | 0 | 1 {
  if (sig.reasoningRank !== 0) return sig.reasoningRank;
  return displayName ? detectReasoningRank(displayName) : 0;
}

function compareDisplayNamesNumeric(a: ModelSortableBase, b: ModelSortableBase): number {
  const nameA = (a.displayName ?? '').trim() || a.modelId;
  const nameB = (b.displayName ?? '').trim() || b.modelId;
  const byName = nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
  if (byName !== 0) return byName;
  return a.modelId.localeCompare(b.modelId, undefined, { numeric: true, sensitivity: 'base' });
}

function buildPublisherSortContext<T extends ModelSortableBase>(
  items: readonly T[],
  sigCache: Map<T, ModelVersionSignature>,
): PublisherSortContext {
  const publisherCounts = new Map<string, number>();
  const gensByPublisher = new Map<string, Set<number>>();

  for (const item of items) {
    const pub = resolvePublisherKey(item);
    publisherCounts.set(pub, (publisherCounts.get(pub) ?? 0) + 1);
    const sig = sigCache.get(item) ?? extractModelVersionSignature(item.modelId, item.versionId);
    sigCache.set(item, sig);
    let genSet = gensByPublisher.get(pub);
    if (!genSet) {
      genSet = new Set<number>();
      gensByPublisher.set(pub, genSet);
    }
    genSet.add(sig.generation);
  }

  const genRankByPublisherAndGen = new Map<string, Map<number, number>>();
  for (const [pub, genSet] of gensByPublisher.entries()) {
    const sortedGens = [...genSet].sort((a, b) => b - a);
    const rankMap = new Map<number, number>();
    sortedGens.forEach((gen, idx) => {
      rankMap.set(gen, idx);
    });
    genRankByPublisherAndGen.set(pub, rankMap);
  }

  return { genRankByPublisherAndGen, publisherCounts };
}

function compareWithinSameRank(
  a: ModelSortableBase,
  b: ModelSortableBase,
  sigA: ModelVersionSignature,
  sigB: ModelVersionSignature,
): number {
  const stageDiff = launchStageScore(b.launchStage) - launchStageScore(a.launchStage);
  if (stageDiff !== 0) return stageDiff;

  const dateDiff = sigB.dateScore - sigA.dateScore;
  if (dateDiff !== 0) return dateDiff;

  const revDiff = sigB.rev - sigA.rev;
  if (revDiff !== 0) return revDiff;

  const tierDiff = tierScore(b.tier) - tierScore(a.tier);
  if (tierDiff !== 0) return tierDiff;

  const reasoningDiff =
    effectiveReasoningRank(sigB, b.displayName) - effectiveReasoningRank(sigA, a.displayName);
  if (reasoningDiff !== 0) return reasoningDiff;

  return compareDisplayNamesNumeric(a, b);
}

function comparePublisherPriority(
  pubA: string,
  pubB: string,
  publisherCounts: ReadonlyMap<string, number>,
): number {
  if (pubA === pubB) return 0;
  if (pubA === 'google') return -1;
  if (pubB === 'google') return 1;
  const countDiff = (publisherCounts.get(pubB) ?? 0) - (publisherCounts.get(pubA) ?? 0);
  if (countDiff !== 0) return countDiff;
  return pubA.localeCompare(pubB);
}

function compareWithPublisherContext<T extends ModelSortableBase>(
  a: T,
  b: T,
  sigCache: Map<T, ModelVersionSignature>,
  ctx: PublisherSortContext,
): number {
  const sigA = sigCache.get(a) ?? extractModelVersionSignature(a.modelId, a.versionId);
  const sigB = sigCache.get(b) ?? extractModelVersionSignature(b.modelId, b.versionId);
  const pubA = resolvePublisherKey(a);
  const pubB = resolvePublisherKey(b);

  const rankA = ctx.genRankByPublisherAndGen.get(pubA)?.get(sigA.generation) ?? Number.MAX_SAFE_INTEGER;
  const rankB = ctx.genRankByPublisherAndGen.get(pubB)?.get(sigB.generation) ?? Number.MAX_SAFE_INTEGER;
  if (rankA !== rankB) return rankA - rankB;

  const pubDiff = comparePublisherPriority(pubA, pubB, ctx.publisherCounts);
  if (pubDiff !== 0) return pubDiff;

  return compareWithinSameRank(a, b, sigA, sigB);
}

/**
 * Standalone newest-first comparator for two models (used as a tie-breaker in
 * routing tables, catalogs, and dropdowns when no multi-publisher rank table is needed).
 */
export function compareModelsNewestFirst(
  a: ModelSortableBase,
  b: ModelSortableBase,
): number {
  const sigA = extractModelVersionSignature(a.modelId, a.versionId);
  const sigB = extractModelVersionSignature(b.modelId, b.versionId);

  if (sigA.generation !== sigB.generation) {
    return sigB.generation - sigA.generation;
  }

  const stageDiff = launchStageScore(b.launchStage) - launchStageScore(a.launchStage);
  if (stageDiff !== 0) return stageDiff;

  const dateDiff = sigB.dateScore - sigA.dateScore;
  if (dateDiff !== 0) return dateDiff;

  const revDiff = sigB.rev - sigA.rev;
  if (revDiff !== 0) return revDiff;

  const tierDiff = tierScore(b.tier) - tierScore(a.tier);
  if (tierDiff !== 0) return tierDiff;

  const reasoningDiff =
    effectiveReasoningRank(sigB, b.displayName) - effectiveReasoningRank(sigA, a.displayName);
  if (reasoningDiff !== 0) return reasoningDiff;

  const pubA = resolvePublisherKey(a);
  const pubB = resolvePublisherKey(b);
  if (pubA === 'google' && pubB !== 'google') return -1;
  if (pubB === 'google' && pubA !== 'google') return 1;

  return compareDisplayNamesNumeric(a, b);
}

function isNeedsGcpEnablement(status: string | null | undefined): boolean {
  return Boolean(status && NEEDS_ENABLEMENT_STATUSES.has(status));
}

function isCatalogMapValueActive(val: unknown): boolean {
  if (typeof val === 'boolean') return val;
  if (val && typeof val === 'object') {
    const entry = val as { enabled?: boolean; lifecycleStatus?: string | null };
    if (typeof entry.enabled === 'boolean') {
      return entry.enabled && (entry.lifecycleStatus ?? 'active') !== 'draft';
    }
    return true;
  }
  return Boolean(val);
}

function resolveIsActivePreset<T extends ModelGardenSortable>(
  preset: T,
  options?: SortModelGardenOptions<T>,
): boolean {
  const activeSource = options?.isActiveInCatalog;
  if (typeof activeSource === 'function') {
    return activeSource(preset);
  }
  if (activeSource instanceof Set) {
    const idLower = preset.modelId.toLowerCase();
    const upLower = preset.upstreamModelId?.trim().toLowerCase() ?? '';
    return (
      activeSource.has(preset.modelId) ||
      activeSource.has(idLower) ||
      (Boolean(upLower) && (activeSource.has(preset.upstreamModelId!.trim()) || activeSource.has(upLower)))
    );
  }
  if (activeSource instanceof Map) {
    const idLower = preset.modelId.toLowerCase();
    const direct = activeSource.get(idLower) ?? activeSource.get(preset.modelId);
    if (direct !== undefined && isCatalogMapValueActive(direct)) {
      return true;
    }
    const upLower = preset.upstreamModelId?.trim().toLowerCase() ?? '';
    if (upLower) {
      const byUp = activeSource.get(upLower) ?? activeSource.get(preset.upstreamModelId!.trim());
      if (byUp !== undefined && isCatalogMapValueActive(byUp)) {
        return true;
      }
    }
    return false;
  }
  return Boolean(preset.isActiveInCatalog);
}

function safeRate(val: number | null | undefined): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : Number.POSITIVE_INFINITY;
}

/**
 * Sorts Vertex AI Model Garden MaaS presets using within-publisher generation rank
 * (`genRankInPublisher`) so Page 1 always highlights every publisher's newest flagship
 * generation while single-publisher views stay strictly monotonic newest-first.
 */
export function sortModelGardenPresets<T extends ModelGardenSortable>(
  presets: readonly T[],
  mode: ModelGardenSortMode = 'newest',
  options?: SortModelGardenOptions<T>,
): T[] {
  if (presets.length <= 1) return [...presets];

  if (mode === 'name') {
    return [...presets].sort(compareDisplayNamesNumeric);
  }

  const sigCache = new Map<T, ModelVersionSignature>();
  const ctx = buildPublisherSortContext(presets, sigCache);

  if (mode === 'active') {
    const activeCache = new Map<T, number>();
    for (const p of presets) {
      activeCache.set(p, resolveIsActivePreset(p, options) ? 1 : 0);
    }
    return [...presets].sort((a, b) => {
      const activeDiff = (activeCache.get(b) ?? 0) - (activeCache.get(a) ?? 0);
      if (activeDiff !== 0) return activeDiff;
      const enableDiff =
        (isNeedsGcpEnablement(a.gcpEnablementStatus) ? 1 : 0) -
        (isNeedsGcpEnablement(b.gcpEnablementStatus) ? 1 : 0);
      if (enableDiff !== 0) return enableDiff;
      return compareWithPublisherContext(a, b, sigCache, ctx);
    });
  }

  if (mode === 'lowest_cost') {
    return [...presets].sort((a, b) => {
      const outDiff = safeRate(a.outputUsdPer1m) - safeRate(b.outputUsdPer1m);
      if (outDiff !== 0) return outDiff;
      const inDiff = safeRate(a.inputUsdPer1m) - safeRate(b.inputUsdPer1m);
      if (inDiff !== 0) return inDiff;
      return compareWithPublisherContext(a, b, sigCache, ctx);
    });
  }

  return [...presets].sort((a, b) => compareWithPublisherContext(a, b, sigCache, ctx));
}

function readSpendUsd(spendByModel: ModelSpendLookup, modelId: string): number {
  if (!spendByModel) return 0;
  const val = spendByModel.get(modelId);
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (val && typeof val === 'object' && typeof val.spendUsd === 'number') {
    return Number.isFinite(val.spendUsd) ? val.spendUsd : 0;
  }
  return 0;
}

function isActiveCatalogModel(model: CatalogModelSortable): boolean {
  return model.enabled !== false && (model.lifecycleStatus ?? 'active') !== 'draft';
}

/**
 * Sorts org Model Catalog entries by spend (with active-first + newest-first Day-0
 * tie-breakers), newest generation, active status, lowest cost, or alphabetical name.
 */
export function sortCatalogModels<T extends CatalogModelSortable>(
  models: readonly T[],
  spendByModel: ModelSpendLookup,
  mode: CatalogSortMode = 'spend',
): T[] {
  if (models.length <= 1) return [...models];

  if (mode === 'name') {
    return [...models].sort(compareDisplayNamesNumeric);
  }

  const sigCache = new Map<T, ModelVersionSignature>();
  const ctx = buildPublisherSortContext(models, sigCache);

  if (mode === 'newest') {
    return [...models].sort((a, b) => compareWithPublisherContext(a, b, sigCache, ctx));
  }

  if (mode === 'active') {
    return [...models].sort((a, b) => {
      const activeDiff = (isActiveCatalogModel(b) ? 1 : 0) - (isActiveCatalogModel(a) ? 1 : 0);
      if (activeDiff !== 0) return activeDiff;
      const enabledDiff = (b.enabled !== false ? 1 : 0) - (a.enabled !== false ? 1 : 0);
      if (enabledDiff !== 0) return enabledDiff;
      return compareWithPublisherContext(a, b, sigCache, ctx);
    });
  }

  if (mode === 'lowest_cost') {
    return [...models].sort((a, b) => {
      const outDiff = safeRate(a.outputUsdPer1m) - safeRate(b.outputUsdPer1m);
      if (outDiff !== 0) return outDiff;
      const inDiff = safeRate(a.inputUsdPer1m) - safeRate(b.inputUsdPer1m);
      if (inDiff !== 0) return inDiff;
      return compareWithPublisherContext(a, b, sigCache, ctx);
    });
  }

  // Default: 'spend' -> spendUsd DESC, active/enabled & non-draft first, then newest-first
  return [...models].sort((a, b) => {
    const spendDiff = readSpendUsd(spendByModel, b.modelId) - readSpendUsd(spendByModel, a.modelId);
    if (spendDiff !== 0) return spendDiff;
    const activeDiff = (isActiveCatalogModel(b) ? 1 : 0) - (isActiveCatalogModel(a) ? 1 : 0);
    if (activeDiff !== 0) return activeDiff;
    return compareWithPublisherContext(a, b, sigCache, ctx);
  });
}
