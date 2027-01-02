import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import {
  NO_DOWNGRADE_SENTINEL,
  compareModelsNewestFirst,
  isModelSelectableForRouting,
  type ModelCatalogEntry,
  type ModelProvider,
  type ModelRoutingRulesResponse,
  type ModelTier,
  type ModelWireProtocol,
  type UpdateModelRoutingRulesInput,
} from '@agy/shared';
import {
  ArrowDown,
  ArrowRight,
  ArrowRightLeft,
  ArrowUp,
  Check,
  Layers,
  RotateCcw,
  Route,
  SlidersHorizontal,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import { getModels } from '../../api/client';
import { getModelRoutingRules, updateModelRoutingRules } from '../../api/modelRouting';
import { Link, useRouter } from '../../router';
import { allowedViews, canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatProviderLabel, formatTierLabel, pluralize } from '../../utils/format';
import { ModelVendorIcon } from '../icons/BrandIcons';
import { ReadOnlyNotice, ToggleSwitch, useUnsavedChangesGuard } from '../settings/SettingsShared';
import { useToast } from '../ToastProvider';
import { Callout } from '../ui/Callout';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { VendorMark } from '../ui/Face';
import { LoadError, Skeleton } from '../ui/Page';
import { SearchableSelect } from '../ui/SearchableSelect';
import { Table, Th } from '../ui/Table';
import { shortRate, wireProtocolOf } from './catalog/modelText';

export interface RoutingModelInfo {
  modelId: string;
  displayName: string;
  provider: ModelProvider;
  tier: ModelTier;
  enabled: boolean;
  selectable: boolean;
  wireProtocol: ModelWireProtocol;
  inputUsdPer1m: number;
  outputUsdPer1m: number;
}

export interface ModelOverrideDraft {
  /** `null` = follow global default, `'__none__'` = never downgrade, or explicit model ID. */
  downgradeTargetModelId: string | null;
  /** Empty = follow global error failover chain; non-empty = per-model ordered failover chain. */
  fallbackModelIds: string[];
}

export interface RoutingDraft {
  autoDowngradeEnabled: boolean;
  defaultDowngradeModelId: string | null;
  defaultFallbackModelIds: string[];
  overrides: Record<string, ModelOverrideDraft>;
}

export interface EffectiveDowngradeResolution {
  targetId: string | null;
  source: 'off' | 'never' | 'custom' | 'global' | 'economy_floor' | 'protocol_mismatch';
  savingsPct: number | null;
}

export interface EffectiveFailoverResolution {
  chain: string[];
  isCustom: boolean;
  isBuiltIn?: boolean;
}

/** Antigravity sends requests in Google GenAI format for every model, including partner models. */
export const ANTIGRAVITY_REQUEST_PROTOCOL: ModelWireProtocol = 'genai';

/** Copy shown when a routing target cannot be used for Antigravity calls. */
export const NOT_USED_FOR_ANTIGRAVITY_LABEL = 'Not used for Antigravity calls';

/** Built-in gateway failover chains used only when the API or catalog does not supply them. */
export const BUILTIN_FALLBACK_CHAINS: Readonly<Record<string, readonly string[]>> = {
  'gemini-4-argon': ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen'],
  'gemini-4-carbon': ['gemini-4-neon', 'gemini-4-hydrogen'],
  'gemini-4-neon': ['gemini-4-hydrogen'],
};

export type RoutingRulesWithBuiltIns = ModelRoutingRulesResponse & {
  builtinFallbackChains?: Readonly<Record<string, readonly string[]>> | null;
  builtInFallbackChains?: Readonly<Record<string, readonly string[]>> | null;
  defaultFallbackChains?: Readonly<Record<string, readonly string[]>> | null;
};

type RoutingItemWithBuiltIns = ModelRoutingRulesResponse['items'][number] & {
  builtinFallbackModelIds?: readonly string[] | null;
  builtInFallbackModelIds?: readonly string[] | null;
};

type CatalogModelWithBuiltIns = ModelCatalogEntry & {
  builtinFallbackModelIds?: readonly string[] | null;
  builtInFallbackModelIds?: readonly string[] | null;
  defaultFallbackModelIds?: readonly string[] | null;
};

function normalizeChainMap(
  raw: Readonly<Record<string, readonly string[]>> | null | undefined,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [modelId, chain] of Object.entries(raw)) {
    if (!Array.isArray(chain)) continue;
    const cleaned = chain
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0 && id !== modelId)
      .map((id) => id.trim());
    out[modelId] = [...new Set(cleaned)];
  }
  return out;
}

/**
 * Resolves built-in failover chains from the routing API response or catalog metadata when present,
 * falling back to `BUILTIN_FALLBACK_CHAINS` only when the server does not return them.
 */
export function resolveBuiltInFallbackChains(
  rules: RoutingRulesWithBuiltIns | null | undefined,
  catalogModels: readonly ModelCatalogEntry[] = [],
): Readonly<Record<string, readonly string[]>> {
  const apiMap =
    rules?.builtinFallbackChains ?? rules?.builtInFallbackChains ?? rules?.defaultFallbackChains;
  if (apiMap && typeof apiMap === 'object') {
    return normalizeChainMap(apiMap);
  }

  const derived: Record<string, string[]> = {};
  let hasDerived = false;
  const hasGlobal = (rules?.defaultFallbackModelIds?.length ?? 0) > 0;

  for (const rawItem of rules?.items ?? []) {
    const item = rawItem as RoutingItemWithBuiltIns;
    const explicit = item.builtinFallbackModelIds ?? item.builtInFallbackModelIds;
    const inferred =
      !hasGlobal && (item.fallbackModelIds?.length ?? 0) === 0
        ? item.effectiveFallbackModelIds
        : undefined;
    const candidate = Array.isArray(explicit)
      ? explicit
      : Array.isArray(inferred) && inferred.length > 0
        ? inferred
        : null;
    if (candidate) {
      hasDerived = true;
      derived[item.modelId] = [
        ...new Set(candidate.filter((id) => typeof id === 'string' && id.trim() && id !== item.modelId)),
      ];
    }
  }

  for (const rawModel of catalogModels) {
    const m = rawModel as CatalogModelWithBuiltIns;
    if (derived[m.modelId]) continue;
    const candidate =
      m.builtinFallbackModelIds ?? m.builtInFallbackModelIds ?? m.defaultFallbackModelIds;
    if (Array.isArray(candidate) && candidate.length > 0) {
      hasDerived = true;
      derived[m.modelId] = [
        ...new Set(candidate.filter((id) => typeof id === 'string' && id.trim() && id !== m.modelId)),
      ];
    }
  }

  return hasDerived ? derived : BUILTIN_FALLBACK_CHAINS;
}

export interface EnabledToolProtocols {
  copilotEnabled?: boolean;
  claudeCodeEnabled?: boolean;
  codexEnabled?: boolean;
}

export interface ProtocolCompatibilityChip {
  protocol: ModelWireProtocol;
  label: string;
  compatible: boolean;
}

/**
 * Returns per-protocol compatibility indicators for a target model or failover chain,
 * covering Antigravity (GenAI) plus enabled Claude Code (Anthropic) and Codex/Copilot (OpenAI) tools.
 */
export function buildProtocolCompatibilityChips(
  targets: readonly (Pick<RoutingModelInfo, 'wireProtocol'> | null | undefined)[],
  enabled: EnabledToolProtocols = {},
): ProtocolCompatibilityChip[] {
  const validTargets = targets.filter(
    (t): t is Pick<RoutingModelInfo, 'wireProtocol'> => Boolean(t),
  );
  const supports = (reqProto: ModelWireProtocol) =>
    validTargets.some((t) => isWireProtocolCompatible(reqProto, t.wireProtocol));
  const chips: ProtocolCompatibilityChip[] = [
    { protocol: 'genai', label: 'Antigravity / GenAI', compatible: supports('genai') },
  ];
  if (enabled.claudeCodeEnabled === true) {
    chips.push({
      protocol: 'anthropic',
      label: 'Claude Code / Anthropic',
      compatible: supports('anthropic'),
    });
  }
  const hasCopilot = enabled.copilotEnabled !== false;
  const hasCodex = enabled.codexEnabled === true;
  if (hasCopilot || hasCodex) {
    const label =
      hasCodex && hasCopilot
        ? 'Codex & Copilot / OpenAI'
        : hasCodex
          ? 'Codex / OpenAI'
          : 'Copilot / OpenAI';
    chips.push({ protocol: 'openai', label, compatible: supports('openai') });
  }
  return chips;
}

function formatCompatibleProtocolsHint(
  target: Pick<RoutingModelInfo, 'wireProtocol'>,
  enabled: EnabledToolProtocols,
): string {
  const supported = buildProtocolCompatibilityChips([target], enabled)
    .filter((c) => c.compatible)
    .map((c) => c.label);
  if (supported.length === 0) return NOT_USED_FOR_ANTIGRAVITY_LABEL;
  if (isUsableForAntigravity(target)) return `Works with ${supported.join(', ')}`;
  return `${NOT_USED_FOR_ANTIGRAVITY_LABEL} · Works with ${supported.join(', ')}`;
}

const TIER_RANK_CHEAPEST: Record<ModelTier, number> = {
  flash_lite: 0,
  flash: 1,
  pro: 2,
  frontier: 3,
};

const TIER_RANK_RECOMMENDED_FAILOVER: Record<ModelTier, number> = {
  pro: 0,
  flash: 1,
  flash_lite: 2,
  frontier: 3,
};

const iconBtn =
  'grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-card text-mid transition-colors hover:bg-well hover:text-ink disabled:opacity-35 sm:size-7';

function inferWireProtocol(provider: ModelProvider): ModelWireProtocol {
  if (provider === 'google') return 'genai';
  return provider === 'anthropic' ? 'anthropic' : 'openai';
}

/**
 * Matches gateway `_is_wire_protocol_compatible(req_proto, target_proto)`:
 * - Native Google (`genai`) requires a `genai` target
 * - Native Anthropic (`anthropic`) requires an `anthropic` target
 * - OpenAI-compatible (`openai`) translates across providers via LiteLLM
 *
 * Note: the Gateway checks the format of the incoming request, not the requested model's own format.
 */
export function isWireProtocolCompatible(
  requestProto: ModelWireProtocol | null | undefined,
  targetProto: ModelWireProtocol | null | undefined,
): boolean {
  if (!requestProto || !targetProto || requestProto === targetProto) return true;
  if (requestProto === 'openai') return true;
  if (requestProto === 'genai') return targetProto === 'genai';
  if (requestProto === 'anthropic') return targetProto === 'anthropic';
  return requestProto === targetProto;
}

/**
 * True when the Gateway will use `target` as a backup or downgrade for an Antigravity call.
 * Antigravity sends every request (including Claude, GPT, and Grok) in Google `genai` format,
 * so only `genai` (Gemini) targets pass `_is_wire_protocol_compatible('genai', target_proto)`.
 */
export function isUsableForAntigravity(
  target: Pick<RoutingModelInfo, 'wireProtocol'> | null | undefined,
): boolean {
  if (!target) return false;
  return isWireProtocolCompatible(ANTIGRAVITY_REQUEST_PROTOCOL, target.wireProtocol);
}

export function normalizeRoutingModels(
  rules: ModelRoutingRulesResponse,
  catalogModels: readonly ModelCatalogEntry[] = [],
): RoutingModelInfo[] {
  const catalogById = new Map(catalogModels.map((m) => [m.modelId, m]));
  const seen = new Set<string>();
  const out: RoutingModelInfo[] = [];

  for (const item of rules.items) {
    seen.add(item.modelId);
    const cat = catalogById.get(item.modelId);
    const provider: ModelProvider = cat?.provider ?? item.provider ?? 'google';
    const tier: ModelTier = cat?.tier ?? item.tier ?? 'pro';
    const enabled = cat ? cat.enabled : item.enabled !== false;
    const selectable = cat ? isModelSelectableForRouting(cat) : enabled;
    out.push({
      modelId: item.modelId,
      displayName: cat?.displayName ?? item.displayName ?? item.modelId,
      provider,
      tier,
      enabled,
      selectable,
      wireProtocol: cat ? wireProtocolOf(cat) : inferWireProtocol(provider),
      inputUsdPer1m: cat?.inputUsdPer1m ?? item.inputUsdPer1m ?? 0,
      outputUsdPer1m: cat?.outputUsdPer1m ?? item.outputUsdPer1m ?? 0,
    });
  }

  for (const cat of catalogModels) {
    if (seen.has(cat.modelId) || !isModelSelectableForRouting(cat)) continue;
    out.push({
      modelId: cat.modelId,
      displayName: cat.displayName,
      provider: cat.provider,
      tier: cat.tier,
      enabled: cat.enabled,
      selectable: true,
      wireProtocol: wireProtocolOf(cat),
      inputUsdPer1m: cat.inputUsdPer1m,
      outputUsdPer1m: cat.outputUsdPer1m,
    });
  }

  return out.sort(
    (a, b) =>
      TIER_RANK_CHEAPEST[b.tier] - TIER_RANK_CHEAPEST[a.tier] ||
      b.outputUsdPer1m - a.outputUsdPer1m ||
      compareModelsNewestFirst(a, b),
  );
}

export function createRoutingDraft(
  rules: ModelRoutingRulesResponse,
  models?: readonly RoutingModelInfo[],
): RoutingDraft {
  const overrides: Record<string, ModelOverrideDraft> = {};
  for (const item of rules.items) {
    overrides[item.modelId] = {
      downgradeTargetModelId: item.downgradeTargetModelId ?? null,
      fallbackModelIds: (item.fallbackModelIds ?? []).filter((id) => id !== item.modelId),
    };
  }
  if (models) {
    for (const m of models) {
      if (!overrides[m.modelId]) {
        overrides[m.modelId] = { downgradeTargetModelId: null, fallbackModelIds: [] };
      }
    }
  }
  return {
    autoDowngradeEnabled: rules.autoDowngradeEnabled,
    defaultDowngradeModelId: rules.defaultDowngradeModelId ?? null,
    defaultFallbackModelIds: [...(rules.defaultFallbackModelIds ?? [])],
    overrides,
  };
}

/**
 * Picks the lowest-cost active Flash or Flash-Lite model usable for Antigravity calls (Gemini first),
 * falling back to the cheapest active Gemini model, then cheapest active model if none are Gemini.
 */
export function pickCheapestFlashModelId(models: readonly RoutingModelInfo[]): string | null {
  const eligible = models.filter((m) => m.selectable);
  if (eligible.length === 0) return null;
  const gemini = eligible.filter(isUsableForAntigravity);
  const candidates = gemini.length > 0 ? gemini : eligible;
  const compare = (a: RoutingModelInfo, b: RoutingModelInfo) =>
    a.outputUsdPer1m - b.outputUsdPer1m ||
    a.inputUsdPer1m - b.inputUsdPer1m ||
    TIER_RANK_CHEAPEST[a.tier] - TIER_RANK_CHEAPEST[b.tier] ||
    compareModelsNewestFirst(a, b);
  const flashModels = candidates.filter((m) => m.tier === 'flash_lite' || m.tier === 'flash');
  const pool = flashModels.length > 0 ? flashModels : candidates;
  return [...pool].sort(compare)[0]?.modelId ?? null;
}

/**
 * Populates up to 3 active routable models preferring Antigravity-usable Gemini models first,
 * ordered cleanly by tier and cost: balanced (Pro) -> economy (Flash -> Flash-Lite) -> Frontier.
 */
export function buildRecommendedFailoverChain(models: readonly RoutingModelInfo[]): string[] {
  const eligible = models.filter((m) => m.selectable);
  if (eligible.length === 0) return [];
  const gemini = eligible.filter(isUsableForAntigravity);
  const pool = gemini.length > 0 ? gemini : eligible;

  const sorted = [...pool].sort(
    (a, b) =>
      TIER_RANK_RECOMMENDED_FAILOVER[a.tier] - TIER_RANK_RECOMMENDED_FAILOVER[b.tier] ||
      a.outputUsdPer1m - b.outputUsdPer1m ||
      a.inputUsdPer1m - b.inputUsdPer1m ||
      compareModelsNewestFirst(a, b),
  );

  // Prefer one representative per tier first (Pro -> Flash -> Flash-Lite) for clean tier stepping.
  const picked: string[] = [];
  for (const tier of ['pro', 'flash', 'flash_lite'] as const) {
    const match = sorted.find((m) => m.tier === tier && !picked.includes(m.modelId));
    if (match) {
      picked.push(match.modelId);
    }
    if (picked.length >= 3) return picked;
  }

  // Fill remaining slots up to 3 in balanced -> economy order.
  for (const m of sorted) {
    if (picked.length >= 3) break;
    if (!picked.includes(m.modelId)) {
      picked.push(m.modelId);
    }
  }
  return picked;
}

/**
 * Returns positive % savings when `target` is strictly cheaper than `source`
 * (mirroring the gateway's cost-direction safety guard). Returns `null` when
 * `target` is equal or more expensive.
 */
export function computeCostSavingsPct(
  source: Pick<RoutingModelInfo, 'inputUsdPer1m' | 'outputUsdPer1m'>,
  target: Pick<RoutingModelInfo, 'inputUsdPer1m' | 'outputUsdPer1m'>,
): number | null {
  if (target.outputUsdPer1m > source.outputUsdPer1m) return null;
  if (target.outputUsdPer1m === source.outputUsdPer1m) {
    if (target.inputUsdPer1m >= source.inputUsdPer1m) return null;
    if (source.inputUsdPer1m <= 0) return null;
    return Math.max(
      1,
      Math.min(99, Math.round(((source.inputUsdPer1m - target.inputUsdPer1m) / source.inputUsdPer1m) * 100)),
    );
  }
  if (source.outputUsdPer1m <= 0) return null;
  return Math.max(
    1,
    Math.min(99, Math.round(((source.outputUsdPer1m - target.outputUsdPer1m) / source.outputUsdPer1m) * 100)),
  );
}

export function compatibleTargetModels(
  source: RoutingModelInfo,
  allModels: readonly RoutingModelInfo[],
  requestProtocol: ModelWireProtocol = ANTIGRAVITY_REQUEST_PROTOCOL,
): RoutingModelInfo[] {
  return allModels.filter(
    (m) =>
      m.selectable &&
      m.modelId !== source.modelId &&
      isWireProtocolCompatible(requestProtocol, m.wireProtocol),
  );
}

export function resolveEffectiveDowngradeForRow(
  model: RoutingModelInfo,
  draft: RoutingDraft,
  modelById: ReadonlyMap<string, RoutingModelInfo>,
): EffectiveDowngradeResolution {
  if (!draft.autoDowngradeEnabled) {
    return { targetId: null, source: 'off', savingsPct: null };
  }
  const override = draft.overrides[model.modelId]?.downgradeTargetModelId ?? null;
  if (override === NO_DOWNGRADE_SENTINEL) {
    return { targetId: null, source: 'never', savingsPct: null };
  }
  let candidateId = override ?? draft.defaultDowngradeModelId;
  if (!candidateId) {
    const compatible = compatibleTargetModels(model, [...modelById.values()]);
    candidateId = pickCheapestFlashModelId(compatible);
  }
  if (!candidateId || candidateId === model.modelId) {
    return { targetId: null, source: 'economy_floor', savingsPct: null };
  }
  const target = modelById.get(candidateId);
  if (!target) {
    return { targetId: candidateId, source: override ? 'custom' : 'global', savingsPct: null };
  }
  const savingsPct = computeCostSavingsPct(model, target);
  if (savingsPct === null) {
    return { targetId: null, source: 'economy_floor', savingsPct: null };
  }
  if (!isUsableForAntigravity(target)) {
    return { targetId: null, source: 'protocol_mismatch', savingsPct: null };
  }
  return { targetId: candidateId, source: override ? 'custom' : 'global', savingsPct };
}

export function resolveEffectiveFailoverForRow(
  model: RoutingModelInfo,
  draft: RoutingDraft,
  modelById?: ReadonlyMap<string, RoutingModelInfo>,
  builtInChains: Readonly<Record<string, readonly string[]>> = BUILTIN_FALLBACK_CHAINS,
): EffectiveFailoverResolution {
  const custom = (draft.overrides[model.modelId]?.fallbackModelIds ?? []).filter(
    (id) => id !== model.modelId,
  );
  if (custom.length > 0) {
    return { chain: custom, isCustom: true };
  }
  if (draft.defaultFallbackModelIds.length > 0) {
    return {
      chain: draft.defaultFallbackModelIds.filter((id) => id !== model.modelId),
      isCustom: false,
    };
  }
  const builtIn = (builtInChains[model.modelId] ?? []).filter(
    (id) => id !== model.modelId && (!modelById || Boolean(modelById.get(id)?.selectable)),
  );
  if (builtIn.length > 0) {
    return { chain: builtIn, isCustom: false, isBuiltIn: true };
  }
  return { chain: [], isCustom: false };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function countPendingRoutingChanges(saved: RoutingDraft, draft: RoutingDraft): number {
  let count = 0;
  if (draft.autoDowngradeEnabled !== saved.autoDowngradeEnabled) count += 1;
  if ((draft.defaultDowngradeModelId ?? null) !== (saved.defaultDowngradeModelId ?? null)) count += 1;
  if (!sameList(draft.defaultFallbackModelIds, saved.defaultFallbackModelIds)) count += 1;

  const ids = new Set([...Object.keys(saved.overrides), ...Object.keys(draft.overrides)]);
  for (const id of ids) {
    const prev = saved.overrides[id] ?? { downgradeTargetModelId: null, fallbackModelIds: [] };
    const next = draft.overrides[id] ?? { downgradeTargetModelId: null, fallbackModelIds: [] };
    if (
      (prev.downgradeTargetModelId ?? null) !== (next.downgradeTargetModelId ?? null) ||
      !sameList(prev.fallbackModelIds, next.fallbackModelIds)
    ) {
      count += 1;
    }
  }
  return count;
}

export function buildRoutingUpdatePayload(
  saved: RoutingDraft,
  draft: RoutingDraft,
): UpdateModelRoutingRulesInput {
  const overrides: NonNullable<UpdateModelRoutingRulesInput['overrides']> = [];
  const ids = new Set([...Object.keys(saved.overrides), ...Object.keys(draft.overrides)]);
  for (const modelId of ids) {
    const prev = saved.overrides[modelId] ?? { downgradeTargetModelId: null, fallbackModelIds: [] };
    const next = draft.overrides[modelId] ?? { downgradeTargetModelId: null, fallbackModelIds: [] };
    const dgChanged = (prev.downgradeTargetModelId ?? null) !== (next.downgradeTargetModelId ?? null);
    const fbChanged = !sameList(prev.fallbackModelIds, next.fallbackModelIds);
    if (dgChanged || fbChanged) {
      overrides.push({
        modelId,
        downgradeTargetModelId: next.downgradeTargetModelId ?? null,
        fallbackModelIds: [...next.fallbackModelIds],
      });
    }
  }
  return {
    autoDowngradeEnabled: draft.autoDowngradeEnabled,
    defaultDowngradeModelId: draft.defaultDowngradeModelId ?? null,
    defaultFallbackModelIds: [...draft.defaultFallbackModelIds],
    ...(overrides.length > 0 ? { overrides } : {}),
  };
}

function modelPriceSummary(m: Pick<RoutingModelInfo, 'inputUsdPer1m' | 'outputUsdPer1m'>): string {
  return `${shortRate(m.inputUsdPer1m)} / ${shortRate(m.outputUsdPer1m)}`;
}

export interface EvalRoutingHandoffParams {
  action?: string;
  targetModel?: string;
  sourceModel?: string;
  evalRun?: string;
}

export interface EvalRoutingHandoffResult {
  draft: RoutingDraft;
  targetModelId: string;
  sourceModelId: string | null;
  mode: 'override' | 'global';
  evalRunId: string | null;
}

/**
 * Applies `?action=apply_downgrade&targetModel=...&sourceModel=...&evalRun=...` query parameters
 * onto a routing draft without saving immediately, so admins can review before committing.
 */
export function applyEvalRoutingHandoffDraft(
  baseDraft: RoutingDraft,
  models: readonly RoutingModelInfo[],
  params: EvalRoutingHandoffParams,
): EvalRoutingHandoffResult | null {
  if (params.action?.trim().toLowerCase() !== 'apply_downgrade') return null;
  const targetModelId = params.targetModel?.trim() || '';
  if (!targetModelId) return null;

  const sourceCandidate = params.sourceModel?.trim() || '';
  const evalRunId = params.evalRun?.trim() || null;
  const routableIds = new Set(models.filter((m) => m.selectable).map((m) => m.modelId));
  const usePerModelOverride =
    Boolean(sourceCandidate) &&
    sourceCandidate !== targetModelId &&
    (routableIds.size === 0 || routableIds.has(sourceCandidate));

  if (usePerModelOverride) {
    const existing = baseDraft.overrides[sourceCandidate] ?? {
      downgradeTargetModelId: null,
      fallbackModelIds: [],
    };
    return {
      draft: {
        ...baseDraft,
        autoDowngradeEnabled: true,
        overrides: {
          ...baseDraft.overrides,
          [sourceCandidate]: {
            ...existing,
            downgradeTargetModelId: targetModelId,
          },
        },
      },
      targetModelId,
      sourceModelId: sourceCandidate,
      mode: 'override',
      evalRunId,
    };
  }

  return {
    draft: {
      ...baseDraft,
      autoDowngradeEnabled: true,
      defaultDowngradeModelId: targetModelId,
    },
    targetModelId,
    sourceModelId: null,
    mode: 'global',
    evalRunId,
  };
}

export interface ModelRoutingViewProps {
  /** Optional preloaded routing rules (useful for SSR and unit testing). */
  initialRules?: ModelRoutingRulesResponse | null;
  /** Optional preloaded catalog models (useful for SSR and unit testing). */
  initialModels?: readonly ModelCatalogEntry[];
  /** Optional pre-populated draft state (useful for SSR testing of dirty state). */
  initialDraft?: RoutingDraft | null;
  /** Optional expanded failover editor row ID for initial state inspection. */
  initialEditingFailoverId?: string | null;
}

/** Unified global budget auto-downgrade, global error failover chain, and per-model routing overrides. */
export function ModelRoutingView({
  initialRules = null,
  initialModels,
  initialDraft = null,
  initialEditingFailoverId = null,
}: ModelRoutingViewProps) {
  const { route, setParams } = useRouter();
  const { access, can, capabilities, role } = useSession();
  const { pushToast } = useToast();
  const canEdit = can.canManageModelsAndVault || (!role && capabilities.authMode === 'dev_open');
  const canOpenBudgetPolicies = useMemo(
    () =>
      canOpenPage('budgets', access) &&
      allowedViews('budgets', access).some((v) => v.id === 'policies'),
    [access],
  );

  const handoffParams: EvalRoutingHandoffParams = {
    action: route?.params.action,
    targetModel: route?.params.targetModel,
    sourceModel: route?.params.sourceModel,
    evalRun: route?.params.evalRun,
  };
  const handoffKey =
    handoffParams.action === 'apply_downgrade' && handoffParams.targetModel
      ? `${handoffParams.action}|${handoffParams.targetModel}|${handoffParams.sourceModel ?? ''}|${handoffParams.evalRun ?? ''}`
      : null;

  const [rules, setRules] = useState<ModelRoutingRulesResponse | null>(initialRules);
  const [catalogModels, setCatalogModels] = useState<readonly ModelCatalogEntry[]>(initialModels ?? []);
  const [loading, setLoading] = useState<boolean>(initialRules === null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [editingFailoverId, setEditingFailoverId] = useState<string | null>(initialEditingFailoverId);
  const [appliedHandoffKey, setAppliedHandoffKey] = useState<string | null>(null);
  const [dismissedHandoffKey, setDismissedHandoffKey] = useState<string | null>(null);

  const initialNormalizedModels = useMemo(
    () => (initialRules ? normalizeRoutingModels(initialRules, initialModels ?? []) : []),
    [initialRules, initialModels],
  );
  const initialBaseDraft = useMemo(
    () =>
      initialRules
        ? createRoutingDraft(initialRules, initialNormalizedModels)
        : {
            autoDowngradeEnabled: true,
            defaultDowngradeModelId: null,
            defaultFallbackModelIds: [],
            overrides: {},
          },
    [initialRules, initialNormalizedModels],
  );
  const initialHandoff = useMemo(
    () =>
      initialRules && !initialDraft && canEdit
        ? applyEvalRoutingHandoffDraft(initialBaseDraft, initialNormalizedModels, handoffParams)
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [savedDraft, setSavedDraft] = useState<RoutingDraft>(() => initialBaseDraft);
  const [draft, setDraft] = useState<RoutingDraft>(
    () => initialDraft ?? initialHandoff?.draft ?? initialBaseDraft,
  );
  const [activeHandoff, setActiveHandoff] = useState<EvalRoutingHandoffResult | null>(
    () => initialHandoff,
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [rulesRes, modelsRes] = await Promise.all([
        getModelRoutingRules(),
        getModels().catch(() => [] as ModelCatalogEntry[]),
      ]);
      const normalized = normalizeRoutingModels(rulesRes, modelsRes);
      const nextDraft = createRoutingDraft(rulesRes, normalized);
      setRules(rulesRes);
      setCatalogModels(modelsRes);
      setSavedDraft(nextDraft);
      setDraft(nextDraft);
      setAppliedHandoffKey(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Please try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialRules !== null) return;
    void load();
  }, [initialRules, load]);

  const models = useMemo(
    () => (rules ? normalizeRoutingModels(rules, catalogModels) : []),
    [rules, catalogModels],
  );
  const routableModels = useMemo(() => models.filter((m) => m.selectable), [models]);
  const modelById = useMemo(() => new Map(models.map((m) => [m.modelId, m])), [models]);

  // Apply URL handoff pre-fill once data is loaded (never overwrites user edits after initial application).
  useEffect(() => {
    if (!canEdit || !rules || !handoffKey || appliedHandoffKey === handoffKey) return;
    if (initialHandoff && appliedHandoffKey === null) {
      setAppliedHandoffKey(handoffKey);
      return;
    }
    const result = applyEvalRoutingHandoffDraft(savedDraft, models, handoffParams);
    if (result) {
      setDraft(result.draft);
      setActiveHandoff(result);
      setAppliedHandoffKey(handoffKey);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canEdit, rules, handoffKey, appliedHandoffKey, savedDraft, models]);

  const dismissHandoffBanner = () => {
    if (handoffKey) setDismissedHandoffKey(handoffKey);
    setActiveHandoff(null);
    setParams({
      action: undefined,
      targetModel: undefined,
      sourceModel: undefined,
      evalRun: undefined,
    });
  };

  const pendingChangesCount = useMemo(
    () => countPendingRoutingChanges(savedDraft, draft),
    [savedDraft, draft],
  );
  const dirty = pendingChangesCount > 0;
  useUnsavedChangesGuard(canEdit && dirty);

  const thresholdPct = rules?.downgradeThresholdPct ?? 90;
  const selectedGlobalDowngrade = draft.defaultDowngradeModelId
    ? (modelById.get(draft.defaultDowngradeModelId) ?? null)
    : null;
  const globalDowngradeLabel = selectedGlobalDowngrade
    ? selectedGlobalDowngrade.displayName
    : draft.defaultDowngradeModelId ?? 'Cheapest economy';

  const customOverrideCount = useMemo(
    () =>
      routableModels.filter((m) => {
        const ov = draft.overrides[m.modelId];
        return Boolean(ov?.downgradeTargetModelId || (ov?.fallbackModelIds.length ?? 0) > 0);
      }).length,
    [routableModels, draft.overrides],
  );

  const updateOverride = useCallback(
    (modelId: string, patch: Partial<ModelOverrideDraft>) => {
      setDraft((prev) => {
        const current = prev.overrides[modelId] ?? { downgradeTargetModelId: null, fallbackModelIds: [] };
        return {
          ...prev,
          overrides: {
            ...prev.overrides,
            [modelId]: { ...current, ...patch },
          },
        };
      });
    },
    [],
  );

  const moveGlobalFallback = (from: number, to: number) => {
    setDraft((prev) => {
      const next = [...prev.defaultFallbackModelIds];
      [next[from], next[to]] = [next[to], next[from]];
      return { ...prev, defaultFallbackModelIds: next };
    });
  };

  const handleAutoPickFlash = () => {
    const cheapestId = pickCheapestFlashModelId(routableModels);
    if (!cheapestId) return;
    setDraft((prev) => ({
      ...prev,
      autoDowngradeEnabled: true,
      defaultDowngradeModelId: cheapestId,
    }));
  };

  const handleAutoFillFailover = () => {
    const recommended = buildRecommendedFailoverChain(routableModels);
    if (recommended.length === 0) return;
    setDraft((prev) => ({
      ...prev,
      defaultFallbackModelIds: recommended,
    }));
  };

  const handleDiscard = () => {
    setDraft(savedDraft);
    setEditingFailoverId(null);
  };

  const handleSave = async () => {
    if (!canEdit || !dirty) return;
    setSaving(true);
    try {
      const payload = buildRoutingUpdatePayload(savedDraft, draft);
      const updated = await updateModelRoutingRules(payload);
      const normalized = normalizeRoutingModels(updated, catalogModels);
      const nextSaved = createRoutingDraft(updated, normalized);
      setRules(updated);
      setSavedDraft(nextSaved);
      setDraft(nextSaved);
      setEditingFailoverId(null);
      pushToast({
        variant: 'success',
        title: 'Routing rules saved',
        description: 'Global downgrade and failover changes take effect within 15 seconds.',
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not save routing rules',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setSaving(false);
    }
  };

  if (loading && !rules) {
    return (
      <div className="space-y-[18px]" data-testid="model-routing-loading">
        <Grid>
          <Skeleton className="h-[268px] rounded-2xl [--span:6]" />
          <Skeleton className="h-[268px] rounded-2xl [--span:6]" />
        </Grid>
        <Skeleton className="h-[380px] rounded-2xl" />
      </div>
    );
  }

  if (error && !rules) {
    return <LoadError what="Routing & fallbacks" detail={error} onRetry={() => void load()} />;
  }

  const enabledProtocols: EnabledToolProtocols = {
    copilotEnabled: capabilities.copilotEnabled,
    claudeCodeEnabled: capabilities.claudeCodeEnabled,
    codexEnabled: capabilities.codexEnabled,
  };
  const builtInFallbackChains = resolveBuiltInFallbackChains(rules, catalogModels);

  const orderedGlobalChoices = [...routableModels].sort(
    (a, b) => Number(isUsableForAntigravity(b)) - Number(isUsableForAntigravity(a)),
  );
  const availableGlobalFailoverChoices = orderedGlobalChoices.filter(
    (m) => !draft.defaultFallbackModelIds.includes(m.modelId),
  );
  const globalDowngradeUnusable = Boolean(
    draft.autoDowngradeEnabled &&
      selectedGlobalDowngrade &&
      !isUsableForAntigravity(selectedGlobalDowngrade),
  );
  const globalDowngradeProtocolChips = selectedGlobalDowngrade
    ? buildProtocolCompatibilityChips([selectedGlobalDowngrade], enabledProtocols)
    : [];
  const globalFailoverHasUsable = draft.defaultFallbackModelIds.some((id) =>
    isUsableForAntigravity(modelById.get(id)),
  );
  const globalFailoverProtocolChips =
    draft.defaultFallbackModelIds.length > 0
      ? buildProtocolCompatibilityChips(
          draft.defaultFallbackModelIds.map((id) => modelById.get(id)),
          enabledProtocols,
        )
      : [];
  const resolvedBuiltInTargets = routableModels.flatMap((m) =>
    (builtInFallbackChains[m.modelId] ?? []).filter(
      (id) => id !== m.modelId && Boolean(modelById.get(id)?.selectable),
    ),
  );
  const hasAnyBuiltInFallback = resolvedBuiltInTargets.length > 0;
  const builtInAllGemini =
    hasAnyBuiltInFallback &&
    resolvedBuiltInTargets.every((id) => isUsableForAntigravity(modelById.get(id)));
  const globalDowngradeOptions = [
    { value: '', label: 'Cheapest economy (auto)' },
    ...(draft.defaultDowngradeModelId &&
    !routableModels.some((m) => m.modelId === draft.defaultDowngradeModelId)
      ? [
          {
            value: draft.defaultDowngradeModelId,
            label:
              modelById.get(draft.defaultDowngradeModelId)?.displayName ??
              draft.defaultDowngradeModelId,
            searchText: draft.defaultDowngradeModelId,
          },
        ]
      : []),
    ...orderedGlobalChoices.map((m) => ({
      value: m.modelId,
      label: `${m.displayName} · ${formatTierLabel(m.tier)} · ${modelPriceSummary(m)}`,
      hint: formatCompatibleProtocolsHint(m, enabledProtocols),
      searchText: `${m.modelId} ${m.provider}`,
    })),
  ];
  const globalFailoverOptions = availableGlobalFailoverChoices.map((m) => ({
    value: m.modelId,
    label: `${m.displayName} · ${formatTierLabel(m.tier)} · ${modelPriceSummary(m)}`,
    hint: formatCompatibleProtocolsHint(m, enabledProtocols),
    searchText: `${m.modelId} ${m.provider}`,
  }));

  return (
    <div className="space-y-[18px] pb-6" data-testid="model-routing-view">
      {!canEdit ? (
        <ReadOnlyNotice message="Read-only view. Organization admins can change routing and failover rules." />
      ) : null}

      {activeHandoff && handoffKey && dismissedHandoffKey !== handoffKey ? (
        <Callout
          tone="info"
          testId="routing-eval-handoff-banner"
          title="Pre-filled from model evaluation"
          action={
            <button
              type="button"
              data-testid="btn-dismiss-routing-handoff"
              aria-label="Dismiss recommendation banner"
              onClick={dismissHandoffBanner}
              className="grid size-7 shrink-0 place-items-center rounded-lg text-mid transition-colors hover:bg-card hover:text-ink"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          }
        >
          <p className="text-small text-ink">
            {activeHandoff.mode === 'override' && activeHandoff.sourceModelId ? (
              <>
                Staged budget downgrade from{' '}
                <strong className="font-semibold">
                  {modelById.get(activeHandoff.sourceModelId)?.displayName ?? activeHandoff.sourceModelId}
                </strong>{' '}
                to{' '}
                <strong className="font-semibold">
                  {modelById.get(activeHandoff.targetModelId)?.displayName ?? activeHandoff.targetModelId}
                </strong>
                .
              </>
            ) : (
              <>
                Staged global economy target as{' '}
                <strong className="font-semibold">
                  {modelById.get(activeHandoff.targetModelId)?.displayName ?? activeHandoff.targetModelId}
                </strong>
                .
              </>
            )}{' '}
            Review the staged draft below and click{' '}
            <strong className="font-semibold">Save routing rules</strong> to publish.
            {activeHandoff.evalRunId ? (
              <>
                {' '}
                <Link
                  to={{ page: 'models', view: 'evaluations', params: { evalRun: activeHandoff.evalRunId } }}
                  className="font-medium text-plot underline-offset-2 hover:underline"
                >
                  Back to evaluation run
                </Link>
              </>
            ) : null}
          </p>
        </Callout>
      ) : null}

      <Grid>
        {/* Card 1 — Budget auto-downgrade */}
        <Card
          span={6}
          wide
          icon={ArrowRightLeft}
          tone="blue"
          title="Budget auto-downgrade"
          testId="routing-downgrade-card"
          action={
            <div className="flex items-center gap-2">
              {canOpenBudgetPolicies ? (
                <Link
                  to={{ page: 'budgets', view: 'policies' }}
                  data-testid="routing-threshold-link"
                  className="inline-flex h-[24px] items-center rounded-full bg-accent-subtle px-2.5 text-caption font-semibold text-plot transition-colors hover:bg-blue-1"
                >
                  At {thresholdPct}% cap
                </Link>
              ) : (
                <span
                  data-testid="routing-threshold-pill"
                  className="inline-flex h-[24px] items-center rounded-full bg-well px-2.5 text-caption font-semibold text-mid"
                >
                  At {thresholdPct}% cap
                </span>
              )}
              {canEdit ? (
                <div className="flex items-center gap-1.5">
                  <ToggleSwitch
                    id="routing-auto-downgrade-toggle"
                    testId="routing-auto-downgrade-toggle"
                    label="Enable budget auto-downgrade"
                    checked={draft.autoDowngradeEnabled}
                    onChange={(autoDowngradeEnabled) =>
                      setDraft((prev) => ({ ...prev, autoDowngradeEnabled }))
                    }
                  />
                  <span className="text-caption font-medium text-mid">
                    {draft.autoDowngradeEnabled ? 'On' : 'Off'}
                  </span>
                </div>
              ) : (
                <Chip tone={draft.autoDowngradeEnabled ? 'good' : 'plain'}>
                  {draft.autoDowngradeEnabled ? 'On' : 'Off'}
                </Chip>
              )}
            </div>
          }
        >
          <div className="space-y-4">
            {/* Visual 3-step pill flow */}
            <div
              data-testid="routing-downgrade-flow"
              className="flex flex-wrap items-center gap-1.5 rounded-xl border border-line bg-paper px-2.5 py-2.5"
            >
              <span className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2 py-1 text-caption font-medium whitespace-nowrap text-ink">
                Frontier / Pro model
              </span>
              <ArrowRight className="size-3 shrink-0 text-muted" aria-hidden="true" />
              <span
                className={cn(
                  'inline-flex items-center rounded-full px-2 py-0.5 font-mono-tabular text-caption font-semibold whitespace-nowrap',
                  draft.autoDowngradeEnabled
                    ? 'bg-warn-soft text-warn'
                    : 'bg-well text-muted',
                )}
              >
                {thresholdPct}% cap
              </span>
              <ArrowRight className="size-3 shrink-0 text-muted" aria-hidden="true" />
              {draft.autoDowngradeEnabled ? (
                <span
                  title={globalDowngradeUnusable ? NOT_USED_FOR_ANTIGRAVITY_LABEL : undefined}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-caption font-semibold whitespace-nowrap',
                    globalDowngradeUnusable
                      ? 'border-dashed border-line bg-well text-muted'
                      : 'border-accent-border bg-accent-subtle text-plot',
                  )}
                >
                  {selectedGlobalDowngrade ? (
                    <ModelVendorIcon
                      provider={selectedGlobalDowngrade.provider}
                      modelId={selectedGlobalDowngrade.modelId}
                      size={13}
                    />
                  ) : null}
                  <span>{globalDowngradeLabel}</span>
                </span>
              ) : (
                <span className="inline-flex items-center rounded-lg border border-line bg-well px-2 py-1 text-caption font-medium whitespace-nowrap text-muted">
                  Stays on requested model
                </span>
              )}
            </div>

            {/* Global target selector + 1-click Auto-pick */}
            <div className="space-y-2">
              <label htmlFor="routing-global-downgrade-select" className="ledger-label">
                Global economy target
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <SearchableSelect
                  id="routing-global-downgrade-select"
                  testId="routing-global-downgrade-select"
                  ariaLabel="Global economy target"
                  disabled={!canEdit || !draft.autoDowngradeEnabled}
                  value={draft.defaultDowngradeModelId ?? ''}
                  options={globalDowngradeOptions}
                  onChange={(nextId) =>
                    setDraft((prev) => ({
                      ...prev,
                      defaultDowngradeModelId: nextId || null,
                    }))
                  }
                  placeholder="Cheapest economy (auto)"
                  searchPlaceholder="Search models..."
                  className="min-w-[180px] flex-1"
                />
                {canEdit ? (
                  <button
                    type="button"
                    data-testid="btn-auto-pick-flash"
                    disabled={routableModels.length === 0}
                    onClick={handleAutoPickFlash}
                    className="ledger-btn-secondary shrink-0 px-2.5 text-small whitespace-nowrap"
                  >
                    <Sparkles className="size-3.5 text-plot" aria-hidden="true" />
                    Auto-pick cheapest Flash
                  </button>
                ) : null}
              </div>
              {draft.autoDowngradeEnabled && globalDowngradeProtocolChips.length > 0 ? (
                <div
                  data-testid="routing-global-downgrade-protocols"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {globalDowngradeProtocolChips.map((chip) => (
                    <Chip
                      key={chip.protocol}
                      tone={chip.compatible ? 'good' : 'plain'}
                    >
                      {chip.label}
                    </Chip>
                  ))}
                </div>
              ) : null}
              {globalDowngradeUnusable ? (
                <p data-testid="routing-global-downgrade-warning" className="text-caption text-warn">
                  {NOT_USED_FOR_ANTIGRAVITY_LABEL}. Choose a Gemini target for Antigravity.
                </p>
              ) : null}
              <p className="text-caption text-muted">
                Applies to every active model unless customized below. Economy models stay as-is.
              </p>
            </div>
          </div>
        </Card>

        {/* Card 2 — Error failover chain */}
        <Card
          span={6}
          wide
          icon={Route}
          tone="blue"
          title="Error failover chain"
          testId="routing-failover-card"
          action={
            canEdit ? (
              <button
                type="button"
                data-testid="btn-auto-fill-failover"
                disabled={routableModels.length === 0}
                onClick={handleAutoFillFailover}
                className="ledger-btn-secondary ledger-btn-sm"
              >
                <Wand2 className="size-3.5 text-plot" aria-hidden="true" />
                Auto-fill recommended
              </button>
            ) : null
          }
        >
          <div className="flex flex-1 flex-col justify-between gap-3.5">
            {/* Visual pill flow preview */}
            <div
              data-testid="routing-failover-flow"
              className="flex flex-wrap items-center gap-1.5 rounded-xl border border-line bg-paper px-3.5 py-2.5"
            >
              <span className="inline-flex items-center rounded-full bg-bad-soft px-2.5 py-0.5 text-caption font-semibold text-bad">
                Model error / 429
              </span>
              {draft.defaultFallbackModelIds.length > 0 ? (
                draft.defaultFallbackModelIds.map((id, index) => {
                  const item = modelById.get(id);
                  const usable = isUsableForAntigravity(item);
                  return (
                    <Fragment key={id}>
                      <ArrowRight className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
                      <span
                        data-antigravity-usable={usable ? 'true' : 'false'}
                        title={usable ? undefined : NOT_USED_FOR_ANTIGRAVITY_LABEL}
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-lg border px-2 py-0.5 text-small font-medium',
                          usable
                            ? 'border-line bg-card text-ink'
                            : 'border-dashed border-line bg-well text-muted opacity-65',
                        )}
                      >
                        <span className="font-mono-tabular text-caption text-muted">{index + 1}.</span>
                        <ModelVendorIcon
                          provider={item?.provider ?? 'custom_openai'}
                          modelId={id}
                          size={13}
                        />
                        <span className={cn(!usable && 'line-through decoration-muted/60')}>
                          {item?.displayName ?? id}
                        </span>
                      </span>
                    </Fragment>
                  );
                })
              ) : (
                <>
                  <ArrowRight className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
                  <span className="text-small text-muted">
                    {hasAnyBuiltInFallback
                      ? builtInAllGemini
                        ? 'Using built-in Gemini backups'
                        : 'Using built-in backups'
                      : 'No global backup models set'}
                  </span>
                </>
              )}
            </div>

            {/* Ordered list of global backup models */}
            {draft.defaultFallbackModelIds.length > 0 ? (
              <ol
                data-testid="routing-global-failover-list"
                className="divide-y divide-line rounded-xl border border-line bg-card"
              >
                {draft.defaultFallbackModelIds.map((id, i) => {
                  const m = modelById.get(id);
                  const label = m?.displayName ?? id;
                  const usable = isUsableForAntigravity(m);
                  return (
                    <li
                      key={id}
                      data-testid={`global-failover-item-${id}`}
                      data-antigravity-usable={usable ? 'true' : 'false'}
                      className={cn(
                        'flex items-center gap-2.5 px-3 py-2 text-small',
                        !usable && 'bg-paper/60 text-muted',
                      )}
                    >
                      <span className="w-4 font-mono-tabular text-caption font-semibold text-muted">
                        {i + 1}
                      </span>
                      <VendorMark provider={m?.provider ?? 'custom_openai'} size={24} />
                      <span
                        className={cn(
                          'min-w-0 flex-1 truncate font-medium',
                          usable ? 'text-ink' : 'text-muted',
                        )}
                      >
                        {label}
                      </span>
                      {!usable ? (
                        <Chip tone="plain">{NOT_USED_FOR_ANTIGRAVITY_LABEL}</Chip>
                      ) : m ? (
                        <span className="hidden font-mono-tabular text-caption text-muted sm:inline">
                          {formatTierLabel(m.tier)} · {modelPriceSummary(m)}
                        </span>
                      ) : null}
                      {canEdit ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            aria-label={`Move ${label} up`}
                            disabled={i === 0}
                            onClick={() => moveGlobalFallback(i, i - 1)}
                            className={iconBtn}
                          >
                            <ArrowUp className="size-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Move ${label} down`}
                            disabled={i === draft.defaultFallbackModelIds.length - 1}
                            onClick={() => moveGlobalFallback(i, i + 1)}
                            className={iconBtn}
                          >
                            <ArrowDown className="size-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Remove ${label}`}
                            onClick={() =>
                              setDraft((prev) => ({
                                ...prev,
                                defaultFallbackModelIds: prev.defaultFallbackModelIds.filter(
                                  (x) => x !== id,
                                ),
                              }))
                            }
                            className={`${iconBtn} hover:border-status-blocked-border hover:bg-bad-soft hover:text-bad`}
                          >
                            <X className="size-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            ) : null}

            {/* Add backup model dropdown + hint */}
            <div className="space-y-1.5">
              {canEdit && draft.defaultFallbackModelIds.length < 16 ? (
                <SearchableSelect
                  id="routing-add-global-fallback"
                  testId="routing-add-global-fallback"
                  ariaLabel="Add backup model"
                  value=""
                  options={globalFailoverOptions}
                  placeholder="+ Add backup model..."
                  searchPlaceholder="Search backup models..."
                  emptyText="No matching backup models."
                  onChange={(nextId) => {
                    if (nextId && !draft.defaultFallbackModelIds.includes(nextId)) {
                      setDraft((prev) => ({
                        ...prev,
                        defaultFallbackModelIds: [...prev.defaultFallbackModelIds, nextId],
                      }));
                    }
                  }}
                />
              ) : null}
              {globalFailoverProtocolChips.length > 0 ? (
                <div
                  data-testid="routing-global-failover-protocols"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {globalFailoverProtocolChips.map((chip) => (
                    <Chip
                      key={chip.protocol}
                      tone={chip.compatible ? 'good' : 'plain'}
                    >
                      {chip.label}
                    </Chip>
                  ))}
                </div>
              ) : null}
              {draft.defaultFallbackModelIds.length > 0 && !globalFailoverHasUsable ? (
                <p data-testid="routing-global-failover-warning" className="text-caption text-warn">
                  No usable backup for Antigravity calls. Add a Gemini model.
                </p>
              ) : null}
              <p className="text-caption text-muted">
                Tried automatically in order when any model hits a rate limit or upstream error. Antigravity calls use Gemini backups, Claude Code calls use Anthropic backups, and Codex or Copilot calls can use any compatible target.
              </p>
            </div>
          </div>
        </Card>
      </Grid>

      {/* Bottom Full-Width Card — Active models routing overview */}
      <Card
        span={12}
        flush
        icon={Layers}
        tone="blue"
        title="Active models routing overview"
        testId="routing-models-matrix-card"
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <Chip tone="plain">{pluralize(routableModels.length, 'active model')}</Chip>
            {customOverrideCount > 0 ? (
              <Chip tone="blue">{pluralize(customOverrideCount, 'custom rule')}</Chip>
            ) : (
              <Chip tone="good">All following global</Chip>
            )}
          </div>
        }
      >
        {routableModels.length === 0 ? (
          <EmptyArt
            size="sm"
            scene="list"
            title="No active models to route"
            detail="Enable at least one verified model in the Catalog to configure routing and failover rules."
          />
        ) : (
          <Table
            bare
            label="Active models routing overview"
            minWidth={840}
            testId="routing-models-table"
          >
            <thead>
              <tr>
                <Th>Model</Th>
                <Th>Budget downgrade (at {thresholdPct}%)</Th>
                <Th>Error failover (429 / 5xx)</Th>
                {canEdit ? (
                  <Th align="right" className="w-[1%] whitespace-nowrap">
                    Actions
                  </Th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {routableModels.map((m) => {
                const ov = draft.overrides[m.modelId] ?? {
                  downgradeTargetModelId: null,
                  fallbackModelIds: [],
                };
                const effectiveDg = resolveEffectiveDowngradeForRow(m, draft, modelById);
                const effectiveFb = resolveEffectiveFailoverForRow(
                  m,
                  draft,
                  modelById,
                  builtInFallbackChains,
                );
                const usableFailoverCount = effectiveFb.chain.filter((id) =>
                  isUsableForAntigravity(modelById.get(id)),
                ).length;
                const hasUnusableFailover = effectiveFb.chain.length > usableFailoverCount;
                const compatible = compatibleTargetModels(m, routableModels);
                const currentCustomDg =
                  ov.downgradeTargetModelId && ov.downgradeTargetModelId !== NO_DOWNGRADE_SENTINEL
                    ? ov.downgradeTargetModelId
                    : null;
                const missingCustomDg =
                  currentCustomDg && !compatible.some((c) => c.modelId === currentCustomDg)
                    ? currentCustomDg
                    : null;
                const rowDowngradeOptions = [
                  { value: '', label: `Global default (${globalDowngradeLabel})` },
                  { value: NO_DOWNGRADE_SENTINEL, label: 'Never downgrade' },
                  ...(missingCustomDg
                    ? [
                        {
                          value: missingCustomDg,
                          label: `${modelById.get(missingCustomDg)?.displayName ?? missingCustomDg}${
                            isUsableForAntigravity(modelById.get(missingCustomDg))
                              ? ''
                              : ` · ${NOT_USED_FOR_ANTIGRAVITY_LABEL}`
                          }`,
                          hint: modelById.get(missingCustomDg)
                            ? formatCompatibleProtocolsHint(modelById.get(missingCustomDg)!, enabledProtocols)
                            : undefined,
                          searchText: missingCustomDg,
                        },
                      ]
                    : []),
                  ...compatible.map((candidate) => {
                    const pct = computeCostSavingsPct(m, candidate);
                    return {
                      value: candidate.modelId,
                      label: `${candidate.displayName}${pct !== null ? ` · Saves ${pct}%` : ''}`,
                      hint: formatCompatibleProtocolsHint(candidate, enabledProtocols),
                      searchText: `${candidate.modelId} ${candidate.provider}`,
                    };
                  }),
                ];
                const isEditingFailover = editingFailoverId === m.modelId;
                const availableRowBackups = compatible.filter(
                  (c) => !ov.fallbackModelIds.includes(c.modelId),
                );
                const rowBackupOptions = availableRowBackups.map((candidate) => ({
                  value: candidate.modelId,
                  label: `${candidate.displayName} · ${formatTierLabel(candidate.tier)} · ${modelPriceSummary(candidate)}`,
                  hint: formatCompatibleProtocolsHint(candidate, enabledProtocols),
                  searchText: `${candidate.modelId} ${candidate.provider}`,
                }));
                const rowProtocolChips = buildProtocolCompatibilityChips([m], enabledProtocols);

                const moveRowFallback = (from: number, to: number) => {
                  const next = [...ov.fallbackModelIds];
                  [next[from], next[to]] = [next[to], next[from]];
                  updateOverride(m.modelId, { fallbackModelIds: next });
                };

                return (
                  <Fragment key={m.modelId}>
                    <tr data-testid={`routing-row-${m.modelId}`}>
                      {/* Column 1: Model */}
                      <td className="align-top">
                        <div className="flex items-center gap-2.5">
                          <VendorMark provider={m.provider} size={30} />
                          <div className="min-w-0">
                            <p className="text-body font-semibold whitespace-nowrap text-ink">
                              {m.displayName}
                            </p>
                            <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-caption text-muted">
                              <span>{formatProviderLabel(m.provider)}</span>
                              <span>·</span>
                              <span>{formatTierLabel(m.tier)}</span>
                              <span>·</span>
                              <span className="font-mono-tabular">
                                {shortRate(m.outputUsdPer1m)}/1M out
                              </span>
                            </p>
                            <div
                              data-testid={`row-protocols-${m.modelId}`}
                              className="mt-1 flex flex-wrap items-center gap-1"
                            >
                              {rowProtocolChips
                                .filter((c) => c.compatible)
                                .map((c) => (
                                  <Chip key={c.protocol} tone="blue">
                                    {c.label}
                                  </Chip>
                                ))}
                            </div>
                          </div>
                        </div>
                      </td>

                      {/* Column 2: Budget downgrade */}
                      <td className="align-top">
                        <div className="space-y-1.5">
                          {canEdit ? (
                            <SearchableSelect
                              ariaLabel={`Budget downgrade for ${m.displayName}`}
                              testId={`row-downgrade-select-${m.modelId}`}
                              value={ov.downgradeTargetModelId ?? ''}
                              options={rowDowngradeOptions}
                              onChange={(nextId) =>
                                updateOverride(m.modelId, {
                                  downgradeTargetModelId: nextId || null,
                                })
                              }
                              searchPlaceholder="Search models..."
                              className="w-full min-w-[220px] max-w-[295px]"
                            />
                          ) : (
                            <p className="text-small font-medium text-ink">
                              {ov.downgradeTargetModelId === NO_DOWNGRADE_SENTINEL
                                ? 'Never downgrade'
                                : ov.downgradeTargetModelId
                                  ? (modelById.get(ov.downgradeTargetModelId)?.displayName ??
                                    ov.downgradeTargetModelId)
                                  : `Global (${globalDowngradeLabel})`}
                            </p>
                          )}

                          <div className="flex flex-wrap items-center gap-1.5">
                            {effectiveDg.savingsPct !== null && effectiveDg.targetId ? (
                              <span data-testid={`row-savings-chip-${m.modelId}`}>
                                <Chip tone="good">Saves {effectiveDg.savingsPct}%</Chip>
                              </span>
                            ) : null}
                            {effectiveDg.source === 'custom' && effectiveDg.targetId ? (
                              <Chip tone="blue">Custom</Chip>
                            ) : effectiveDg.source === 'global' && effectiveDg.targetId ? (
                              !draft.defaultDowngradeModelId ? (
                                <span data-testid={`row-auto-target-chip-${m.modelId}`}>
                                  <Chip tone="plain">
                                    → {modelById.get(effectiveDg.targetId)?.displayName ?? effectiveDg.targetId}
                                  </Chip>
                                </span>
                              ) : null
                            ) : effectiveDg.source === 'never' ? (
                              <span className="text-caption text-muted">Always stays on model</span>
                            ) : effectiveDg.source === 'off' ? (
                              <span className="text-caption text-muted">Auto-downgrade is off</span>
                            ) : effectiveDg.source === 'protocol_mismatch' ? (
                              <span
                                data-testid={`row-downgrade-warning-${m.modelId}`}
                                className="text-caption text-warn"
                              >
                                {NOT_USED_FOR_ANTIGRAVITY_LABEL}. Choose a Gemini target.
                              </span>
                            ) : m.tier === 'flash' || m.tier === 'flash_lite' ? (
                              <span className="text-caption text-muted">
                                Economy model, stays as-is
                              </span>
                            ) : (
                              <span className="text-caption text-muted">
                                Already lower cost, stays as-is
                              </span>
                            )}
                          </div>
                        </div>
                      </td>

                      {/* Column 3: Error failover (429 / 5xx) */}
                      <td className="align-top">
                        <div className="space-y-1">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span data-testid={`row-failover-source-${m.modelId}`}>
                              <Chip tone={effectiveFb.isCustom ? 'blue' : 'plain'}>
                                {effectiveFb.isCustom
                                  ? 'Custom'
                                  : effectiveFb.isBuiltIn
                                    ? 'Built-in'
                                    : 'Global'}
                              </Chip>
                            </span>
                            {effectiveFb.chain.length > 0 ? (
                              effectiveFb.chain.map((targetId, idx) => {
                                const target = modelById.get(targetId);
                                const usable = isUsableForAntigravity(target);
                                const name = target?.displayName ?? targetId;
                                return (
                                  <Fragment key={targetId}>
                                    {idx > 0 ? (
                                      <ArrowRight
                                        className="size-3 shrink-0 text-muted"
                                        aria-hidden="true"
                                      />
                                    ) : null}
                                    <span
                                      data-antigravity-usable={usable ? 'true' : 'false'}
                                      title={usable ? undefined : NOT_USED_FOR_ANTIGRAVITY_LABEL}
                                      aria-label={
                                        usable ? name : `${name}, ${NOT_USED_FOR_ANTIGRAVITY_LABEL}`
                                      }
                                      className={cn(
                                        'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-caption font-medium whitespace-nowrap',
                                        usable
                                          ? 'border-line bg-paper text-ink'
                                          : 'border-dashed border-line bg-well text-muted opacity-60',
                                      )}
                                    >
                                      <ModelVendorIcon
                                        provider={target?.provider ?? 'custom_openai'}
                                        modelId={targetId}
                                        size={12}
                                      />
                                      <span className={cn(!usable && 'line-through decoration-muted/60')}>
                                        {name}
                                      </span>
                                    </span>
                                  </Fragment>
                                );
                              })
                            ) : (
                              <span className="text-caption text-muted">No usable backup</span>
                            )}
                          </div>
                          {effectiveFb.chain.length > 0 && usableFailoverCount === 0 ? (
                            <p
                              data-testid={`row-failover-none-${m.modelId}`}
                              className="text-caption text-warn"
                            >
                              No usable backup. {NOT_USED_FOR_ANTIGRAVITY_LABEL}.
                            </p>
                          ) : hasUnusableFailover ? (
                            <p className="text-caption text-muted">
                              {NOT_USED_FOR_ANTIGRAVITY_LABEL} (greyed-out models).
                            </p>
                          ) : null}
                        </div>
                      </td>

                      {/* Column 4: Failover actions */}
                      {canEdit ? (
                        <td className="text-right align-top whitespace-nowrap">
                          <div className="inline-flex flex-nowrap items-center justify-end gap-1.5">
                            {effectiveFb.isCustom ? (
                              <button
                                type="button"
                                data-testid={`btn-reset-failover-${m.modelId}`}
                                onClick={() => {
                                  updateOverride(m.modelId, { fallbackModelIds: [] });
                                  if (isEditingFailover) setEditingFailoverId(null);
                                }}
                                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium whitespace-nowrap text-mid transition-colors hover:bg-well hover:text-ink"
                              >
                                <RotateCcw className="size-3" aria-hidden="true" />
                                Reset to global
                              </button>
                            ) : null}
                            <button
                              type="button"
                              data-testid={`btn-customize-failover-${m.modelId}`}
                              aria-expanded={isEditingFailover}
                              onClick={() =>
                                setEditingFailoverId(isEditingFailover ? null : m.modelId)
                              }
                              className={cn(
                                'ledger-btn-secondary ledger-btn-sm shrink-0 whitespace-nowrap',
                                isEditingFailover && 'border-plot text-plot',
                              )}
                            >
                              <SlidersHorizontal className="size-3" aria-hidden="true" />
                              {isEditingFailover ? 'Done' : 'Customize'}
                            </button>
                          </div>
                        </td>
                      ) : null}
                    </tr>

                    {/* Compact inline failover chain editor row */}
                    {canEdit && isEditingFailover ? (
                      <tr
                        data-testid={`row-failover-editor-${m.modelId}`}
                        className="bg-paper/80 hover:bg-paper/80"
                      >
                        <td colSpan={4} className="px-4 py-3">
                          <div className="anim-fade space-y-2.5 rounded-xl border border-accent-border bg-card p-3.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <p className="text-small font-semibold text-ink">
                                Custom error failover chain for {m.displayName}
                              </p>
                              <div className="flex items-center gap-2">
                                {ov.fallbackModelIds.length === 0 &&
                                draft.defaultFallbackModelIds.some((id) => id !== m.modelId) ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      updateOverride(m.modelId, {
                                        fallbackModelIds: draft.defaultFallbackModelIds.filter(
                                          (id) =>
                                            id !== m.modelId &&
                                            compatible.some((c) => c.modelId === id),
                                        ),
                                      })
                                    }
                                    className="ledger-btn-secondary ledger-btn-sm"
                                  >
                                    Copy global chain
                                  </button>
                                ) : null}
                                {ov.fallbackModelIds.length > 0 ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      updateOverride(m.modelId, { fallbackModelIds: [] })
                                    }
                                    className="ledger-btn-secondary ledger-btn-sm"
                                  >
                                    <RotateCcw className="size-3" aria-hidden="true" />
                                    Reset to global
                                  </button>
                                ) : null}
                              </div>
                            </div>

                            {ov.fallbackModelIds.length > 0 ? (
                              <ol className="divide-y divide-line rounded-xl border border-line bg-paper">
                                {ov.fallbackModelIds.map((targetId, idx) => {
                                  const target = modelById.get(targetId);
                                  const label = target?.displayName ?? targetId;
                                  const usable = isUsableForAntigravity(target);
                                  return (
                                    <li
                                      key={targetId}
                                      className={cn(
                                        'flex items-center gap-2 px-3 py-1.5 text-small',
                                        !usable && 'text-muted',
                                      )}
                                    >
                                      <span className="w-4 font-mono-tabular text-caption text-muted">
                                        {idx + 1}
                                      </span>
                                      <VendorMark
                                        provider={target?.provider ?? 'custom_openai'}
                                        size={22}
                                      />
                                      <span
                                        className={cn(
                                          'min-w-0 flex-1 truncate font-medium',
                                          usable ? 'text-ink' : 'text-muted',
                                        )}
                                      >
                                        {label}
                                      </span>
                                      {!usable ? (
                                        <Chip tone="plain">{NOT_USED_FOR_ANTIGRAVITY_LABEL}</Chip>
                                      ) : null}
                                      <button
                                        type="button"
                                        aria-label={`Move ${label} up`}
                                        disabled={idx === 0}
                                        onClick={() => moveRowFallback(idx, idx - 1)}
                                        className={iconBtn}
                                      >
                                        <ArrowUp className="size-3.5" aria-hidden="true" />
                                      </button>
                                      <button
                                        type="button"
                                        aria-label={`Move ${label} down`}
                                        disabled={idx === ov.fallbackModelIds.length - 1}
                                        onClick={() => moveRowFallback(idx, idx + 1)}
                                        className={iconBtn}
                                      >
                                        <ArrowDown className="size-3.5" aria-hidden="true" />
                                      </button>
                                      <button
                                        type="button"
                                        aria-label={`Remove ${label}`}
                                        onClick={() =>
                                          updateOverride(m.modelId, {
                                            fallbackModelIds: ov.fallbackModelIds.filter(
                                              (x) => x !== targetId,
                                            ),
                                          })
                                        }
                                        className={`${iconBtn} hover:border-status-blocked-border hover:bg-bad-soft hover:text-bad`}
                                      >
                                        <X className="size-3.5" aria-hidden="true" />
                                      </button>
                                    </li>
                                  );
                                })}
                              </ol>
                            ) : (
                              <p className="text-caption text-muted">
                                {effectiveFb.isBuiltIn
                                  ? `Currently using the built-in Gemini backups. Add a backup model below to override for ${m.displayName}.`
                                  : `Currently inheriting the global chain. Add a backup model below to override for ${m.displayName}.`}
                              </p>
                            )}

                            {ov.fallbackModelIds.length < 16 ? (
                              <SearchableSelect
                                ariaLabel={`Add backup model for ${m.displayName}`}
                                testId={`row-add-failover-select-${m.modelId}`}
                                value=""
                                options={rowBackupOptions}
                                placeholder="+ Add backup model..."
                                searchPlaceholder="Search backup models..."
                                emptyText="No matching backup models."
                                onChange={(nextId) => {
                                  if (nextId && !ov.fallbackModelIds.includes(nextId)) {
                                    updateOverride(m.modelId, {
                                      fallbackModelIds: [...ov.fallbackModelIds, nextId],
                                    });
                                  }
                                }}
                                className="max-w-md"
                              />
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      {/* Single Sticky Save Bar */}
      {canEdit && dirty ? (
        <div
          data-testid="routing-sticky-save-bar"
          role="region"
          aria-label="Unsaved routing changes"
          className="anim-rise sticky bottom-4 z-20 flex flex-wrap items-center gap-3 rounded-2xl border border-accent-border bg-card/95 px-4 py-3 shadow-[var(--elevation-floating)] backdrop-blur-sm"
        >
          <span className="preline-badge-count">{pendingChangesCount}</span>
          <span className="mr-auto text-body font-medium text-ink">
            {pluralize(pendingChangesCount, 'pending change')} to routing rules
          </span>
          <button
            type="button"
            data-testid="btn-discard-routing"
            disabled={saving}
            onClick={handleDiscard}
            className="ledger-btn-secondary"
          >
            Discard
          </button>
          <button
            type="button"
            data-testid="btn-save-routing"
            disabled={saving}
            aria-busy={saving}
            onClick={() => void handleSave()}
            className="ledger-btn-primary"
          >
            {saving ? (
              'Saving…'
            ) : (
              <>
                <Check className="size-3.5" aria-hidden="true" />
                Save routing rules
              </>
            )}
          </button>
        </div>
      ) : null}
    </div>
  );
}
