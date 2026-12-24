import { useEffect, useMemo, useState } from 'react';
import {
  DEFAULT_DOWNGRADE_MAP,
  isModelConnectionComplete,
  isModelSelectableForRouting,
  isModelVisibleToUser,
  pickCheapestEconomyModel,
  type BudgetEnforcementMode,
  type BudgetPolicy,
  type BudgetStatus,
  type ModelCatalogEntry,
  type ScopeType,
} from '@agy/shared';
import { upsertBudgetPolicy } from '../../../api/client';
import { formatDisplayCurrency } from '../../../utils/format';
import { useToast } from '../../ToastProvider';
import type { SpendTrend } from '../SpendTrendChart';
import { parseNames } from './ChipListInput';

export interface PolicyTarget {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  policy: BudgetPolicy;
  monthlySpendUsd: number;
  activeTopupUsd: number;
  parentLimitUsd?: number | null;
  /** Spend per day this month, when the page has already loaded it. */
  trend?: SpendTrend;
  ancestorAllowedModels?: Array<{ scopeLabel: string; allowedModels: string[] }>;
}

function fallbackModelDisplayName(modelId: string): string {
  return modelId
    .replace(/^vertex_ai\//i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

/** Everything the cap drawer holds while someone edits: the values, what they lead to, and saving them. */
export function usePolicyForm({
  target,
  models,
  orgTimezone,
  onClose,
  onSaved,
}: {
  target: PolicyTarget | null;
  models: ModelCatalogEntry[];
  orgTimezone: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { pushToast } = useToast();
  const [monthlyUsdLimit, setMonthlyUsdLimit] = useState('0');
  const [monthlyUncapped, setMonthlyUncapped] = useState(false);
  const [dailyUsdLimit, setDailyUsdLimit] = useState('');
  const [alertPct1, setAlertPct1] = useState('70');
  const [alertPct2, setAlertPct2] = useState('85');
  const [downgradePct, setDowngradePct] = useState('90');
  const [hardStopPct, setHardStopPct] = useState('100');
  const [tpmLimit, setTpmLimit] = useState('');
  const [rpmLimit, setRpmLimit] = useState('');
  const [maxParallelRequests, setMaxParallelRequests] = useState('');
  const [restrictModels, setRestrictModels] = useState(false);
  const [allowedModelIds, setAllowedModelIds] = useState<string[]>([]);
  const [allowedMcpServers, setAllowedMcpServers] = useState<string[]>([]);
  const [allowedMcpDraft, setAllowedMcpDraft] = useState('');
  const [blockedMcpServers, setBlockedMcpServers] = useState<string[]>([]);
  const [blockedMcpDraft, setBlockedMcpDraft] = useState('');
  const [blockedTools, setBlockedTools] = useState<string[]>([]);
  const [blockedToolsDraft, setBlockedToolsDraft] = useState('');
  const [maxToolSchemaEstTokens, setMaxToolSchemaEstTokens] = useState('');
  const [maxInputTokensPerRequest, setMaxInputTokensPerRequest] = useState('');
  const [maxCostUsdPerRequest, setMaxCostUsdPerRequest] = useState('');
  const [downgradeMap, setDowngradeMap] = useState<Record<string, string>>({});
  const [enforcementMode, setEnforcementMode] = useState<BudgetEnforcementMode>('enforce');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) return;
    setMonthlyUsdLimit(String(target.policy.monthlyUsdLimit));
    setMonthlyUncapped(Boolean(target.policy.monthlyUncapped));
    setDailyUsdLimit(
      target.scopeType === 'user' &&
        target.policy.dailyUsdLimit !== null &&
        target.policy.dailyUsdLimit !== undefined
        ? String(target.policy.dailyUsdLimit)
        : '',
    );
    setAlertPct1(String(target.policy.alertPct1));
    setAlertPct2(String(target.policy.alertPct2));
    setDowngradePct(String(target.policy.downgradePct));
    setHardStopPct(String(target.policy.hardStopPct));
    setTpmLimit(
      target.policy.tpmLimit !== null && target.policy.tpmLimit !== undefined
        ? String(target.policy.tpmLimit)
        : '',
    );
    setRpmLimit(
      target.policy.rpmLimit !== null && target.policy.rpmLimit !== undefined
        ? String(target.policy.rpmLimit)
        : '',
    );
    setMaxParallelRequests(
      target.policy.maxParallelRequests !== null &&
        target.policy.maxParallelRequests !== undefined
        ? String(target.policy.maxParallelRequests)
        : '',
    );
    const existingAllowed = target.policy.allowedModelIds ?? null;
    if (Array.isArray(existingAllowed) && existingAllowed.length > 0) {
      setRestrictModels(true);
      setAllowedModelIds(existingAllowed);
    } else {
      setRestrictModels(false);
      setAllowedModelIds([]);
    }
    const existingAllowedMcp = Array.isArray(target.policy.allowedMcpServers)
      ? target.policy.allowedMcpServers
      : [];
    const existingBlockedMcp = Array.isArray(target.policy.blockedMcpServers)
      ? target.policy.blockedMcpServers
      : [];
    const existingBlockedTools = Array.isArray(target.policy.blockedTools)
      ? target.policy.blockedTools
      : [];
    setAllowedMcpServers(existingAllowedMcp);
    setAllowedMcpDraft('');
    setBlockedMcpServers(existingBlockedMcp);
    setBlockedMcpDraft('');
    setBlockedTools(existingBlockedTools);
    setBlockedToolsDraft('');
    setMaxToolSchemaEstTokens(
      target.policy.maxToolSchemaEstTokens !== null &&
        target.policy.maxToolSchemaEstTokens !== undefined
        ? String(target.policy.maxToolSchemaEstTokens)
        : '',
    );
    setMaxInputTokensPerRequest(
      target.policy.maxInputTokensPerRequest !== null &&
        target.policy.maxInputTokensPerRequest !== undefined
        ? String(target.policy.maxInputTokensPerRequest)
        : '',
    );
    setMaxCostUsdPerRequest(
      target.policy.maxCostUsdPerRequest !== null &&
        target.policy.maxCostUsdPerRequest !== undefined
        ? String(target.policy.maxCostUsdPerRequest)
        : '',
    );
    setDowngradeMap({
      ...DEFAULT_DOWNGRADE_MAP,
      ...(target.policy.downgradeMap ?? {}),
    });
    setEnforcementMode(target.policy.enforcementMode === 'shadow' ? 'shadow' : 'enforce');
    setFormError(null);
  }, [target]);

  const modelNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of models) {
      map.set(m.modelId, m.displayName);
    }
    return map;
  }, [models]);

  const modelLabel = (modelId: string) =>
    modelNameById.get(modelId) ?? fallbackModelDisplayName(modelId);

  const routableCatalogModels = useMemo(
    () => models.filter((m) => isModelSelectableForRouting(m)),
    [models],
  );

  const frontierModels = useMemo(() => {
    const fromCatalog = routableCatalogModels.filter((m) => m.tier === 'pro' || m.tier === 'frontier');
    if (fromCatalog.length > 0) return fromCatalog.map((m) => m.modelId);
    return routableCatalogModels.length > 0 ? routableCatalogModels.map((m) => m.modelId) : Object.keys(DEFAULT_DOWNGRADE_MAP);
  }, [routableCatalogModels]);

  const fallbackOptions = useMemo(() => {
    const cheapest = pickCheapestEconomyModel(routableCatalogModels);
    const flash = routableCatalogModels.filter((m) => m.tier === 'flash' || m.tier === 'flash_lite');
    const ids =
      flash.length > 0
        ? [
            ...(cheapest ? [cheapest.modelId] : []),
            ...flash.map((m) => m.modelId),
          ]
        : routableCatalogModels.length > 0
          ? [
              ...(cheapest ? [cheapest.modelId] : []),
              ...routableCatalogModels.map((m) => m.modelId),
            ]
          : [];
    return Array.from(new Set(ids));
  }, [routableCatalogModels]);

  const enabledCatalogModels = useMemo(
    () =>
      models.filter((m) =>
        target?.scopeType === 'team'
          ? isModelVisibleToUser(m, { teamId: target.scopeId, allowPilot: true })
          : isModelConnectionComplete(m),
      ),
    [models, target?.scopeType, target?.scopeId],
  );

  const activeAncestorConstraints = useMemo(
    () =>
      (target?.ancestorAllowedModels ?? []).filter(
        (entry) => Array.isArray(entry.allowedModels) && entry.allowedModels.length > 0,
      ),
    [target?.ancestorAllowedModels],
  );

  const ancestorBlockedByMap = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const model of enabledCatalogModels) {
      const blockingScopes: string[] = [];
      for (const ancestor of activeAncestorConstraints) {
        if (!ancestor.allowedModels.includes(model.modelId)) {
          blockingScopes.push(ancestor.scopeLabel);
        }
      }
      if (blockingScopes.length > 0) {
        map.set(model.modelId, blockingScopes);
      }
    }
    return map;
  }, [enabledCatalogModels, activeAncestorConstraints]);

  const ancestorPermittedModelIds = useMemo(
    () =>
      enabledCatalogModels
        .map((m) => m.modelId)
        .filter((modelId) => !ancestorBlockedByMap.has(modelId)),
    [enabledCatalogModels, ancestorBlockedByMap],
  );

  const effectiveAllowedModelIds = useMemo(() => {
    if (!restrictModels) return ancestorPermittedModelIds;
    const localAllowed = new Set(allowedModelIds);
    return ancestorPermittedModelIds.filter((modelId) => localAllowed.has(modelId));
  }, [ancestorPermittedModelIds, restrictModels, allowedModelIds]);

  function toggleAllowedModel(modelId: string) {
    setAllowedModelIds((prev) =>
      prev.includes(modelId) ? prev.filter((id) => id !== modelId) : [...prev, modelId],
    );
  }

  const parsedMonthly = Number(monthlyUsdLimit);
  const previewEffectiveLimit = monthlyUncapped
    ? 0
    : (Number.isFinite(parsedMonthly) && parsedMonthly > 0 ? parsedMonthly : 0) +
      (target?.activeTopupUsd ?? 0);
  const previewPct = monthlyUncapped
    ? 0
    : previewEffectiveLimit > 0
      ? Number((((target?.monthlySpendUsd ?? 0) / previewEffectiveLimit) * 100).toFixed(3))
      : 100;

  const projectedStatus: BudgetStatus = useMemo(() => {
    if (monthlyUncapped) return 'healthy';
    const hs = Number(hardStopPct) || 100;
    const dg = Number(downgradePct) || 90;
    const a1 = Number(alertPct1) || 70;
    if (previewEffectiveLimit === 0 || previewPct >= hs) return 'blocked';
    if (previewPct >= dg) return 'downgraded';
    if (previewPct >= a1) return 'alert';
    return 'healthy';
  }, [monthlyUncapped, previewEffectiveLimit, previewPct, alertPct1, downgradePct, hardStopPct]);

  const exceedsParent =
    !monthlyUncapped &&
    target?.parentLimitUsd !== null &&
    target?.parentLimitUsd !== undefined &&
    target.parentLimitUsd > 0 &&
    Number.isFinite(parsedMonthly) &&
    parsedMonthly > target.parentLimitUsd;

  const moreLimitsCount =
    (tpmLimit.trim() !== '' ? 1 : 0) +
    (rpmLimit.trim() !== '' ? 1 : 0) +
    (maxParallelRequests.trim() !== '' ? 1 : 0) +
    (allowedMcpServers.length > 0 ? 1 : 0) +
    (blockedMcpServers.length > 0 ? 1 : 0) +
    (blockedTools.length > 0 ? 1 : 0) +
    (maxToolSchemaEstTokens.trim() !== '' ? 1 : 0) +
    (maxInputTokensPerRequest.trim() !== '' ? 1 : 0) +
    (maxCostUsdPerRequest.trim() !== '' ? 1 : 0);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!target) return;
    setFormError(null);

    const mLimit = Number(monthlyUsdLimit);
    const dLimit =
      target.scopeType === 'user' && dailyUsdLimit.trim() !== '' ? Number(dailyUsdLimit) : null;
    const a1 = Number(alertPct1);
    const a2 = Number(alertPct2);
    const dg = Number(downgradePct);
    const hs = Number(hardStopPct);
    const supportsVelocity = target.scopeType === 'team' || target.scopeType === 'user';
    const parsedTpm =
      supportsVelocity && tpmLimit.trim() !== '' ? Math.round(Number(tpmLimit)) : null;
    const parsedRpm =
      supportsVelocity && rpmLimit.trim() !== '' ? Math.round(Number(rpmLimit)) : null;
    const parsedParallel =
      supportsVelocity && maxParallelRequests.trim() !== ''
        ? Math.round(Number(maxParallelRequests))
        : null;

    const finalAllowedMcp = Array.from(
      new Set([...allowedMcpServers, ...parseNames(allowedMcpDraft)]),
    );
    const finalBlockedMcp = Array.from(
      new Set([...blockedMcpServers, ...parseNames(blockedMcpDraft)]),
    );
    const finalBlockedTools = Array.from(
      new Set([...blockedTools, ...parseNames(blockedToolsDraft)]),
    );
    const parsedMaxToolSchema =
      maxToolSchemaEstTokens.trim() !== '' ? Math.round(Number(maxToolSchemaEstTokens)) : null;
    const parsedMaxInputTokens =
      maxInputTokensPerRequest.trim() !== '' ? Math.round(Number(maxInputTokensPerRequest)) : null;
    const parsedMaxCostUsd =
      maxCostUsdPerRequest.trim() !== '' ? Number(maxCostUsdPerRequest) : null;

    if (!Number.isFinite(mLimit) || mLimit < 0) {
      setFormError('Monthly cap must be $0 or higher.');
      return;
    }
    if (dLimit !== null && (!Number.isFinite(dLimit) || dLimit < 0)) {
      setFormError('Daily cap must be $0 or higher.');
      return;
    }
    if (parsedTpm !== null && (!Number.isFinite(parsedTpm) || parsedTpm < 1000)) {
      setFormError('Tokens per minute must be at least 1,000, or left blank for no limit.');
      return;
    }
    if (parsedRpm !== null && (!Number.isFinite(parsedRpm) || parsedRpm < 1)) {
      setFormError('Requests per minute must be at least 1, or left blank for no limit.');
      return;
    }
    if (parsedParallel !== null && (!Number.isFinite(parsedParallel) || parsedParallel < 1)) {
      setFormError('Concurrent requests must be at least 1, or left blank for no limit.');
      return;
    }
    if (
      parsedMaxToolSchema !== null &&
      (!Number.isFinite(parsedMaxToolSchema) ||
        parsedMaxToolSchema < 0 ||
        parsedMaxToolSchema > 10_000_000)
    ) {
      setFormError('Max tool schema tokens must be between 0 and 10,000,000.');
      return;
    }
    if (
      parsedMaxInputTokens !== null &&
      (!Number.isFinite(parsedMaxInputTokens) ||
        parsedMaxInputTokens < 0 ||
        parsedMaxInputTokens > 10_000_000)
    ) {
      setFormError('Max input tokens per request must be between 0 and 10,000,000.');
      return;
    }
    if (
      parsedMaxCostUsd !== null &&
      (!Number.isFinite(parsedMaxCostUsd) || parsedMaxCostUsd < 0 || parsedMaxCostUsd > 100_000)
    ) {
      setFormError('Max cost per request must be between $0 and $100,000.');
      return;
    }
    if (!(a1 <= a2 && a2 <= dg && dg <= hs)) {
      setFormError(
        'Thresholds must increase in order: Alert 1 ≤ Alert 2 ≤ Cheaper model ≤ Stop requests.',
      );
      return;
    }
    if (restrictModels && allowedModelIds.length === 0) {
      setFormError(
        'Select at least one allowed model, or switch back to using the parent’s models.',
      );
      return;
    }

    setSaving(true);
    try {
      await upsertBudgetPolicy(target.scopeType, target.scopeId, {
        monthlyUsdLimit: monthlyUncapped ? 0 : mLimit,
        monthlyUncapped,
        dailyUsdLimit: dLimit,
        alertPct1: Math.round(a1),
        alertPct2: Math.round(a2),
        downgradePct: Math.round(dg),
        hardStopPct: Math.round(hs),
        downgradeMap,
        resetTimezone: orgTimezone,
        tpmLimit: parsedTpm,
        rpmLimit: parsedRpm,
        maxParallelRequests: parsedParallel,
        allowedModelIds: restrictModels ? allowedModelIds : null,
        allowedMcpServers: finalAllowedMcp.length > 0 ? finalAllowedMcp : null,
        blockedMcpServers: finalBlockedMcp.length > 0 ? finalBlockedMcp : null,
        blockedTools: finalBlockedTools.length > 0 ? finalBlockedTools : null,
        maxToolSchemaEstTokens: parsedMaxToolSchema,
        maxInputTokensPerRequest: parsedMaxInputTokens,
        maxCostUsdPerRequest: parsedMaxCostUsd,
        enforcementMode,
      });
      pushToast({
        variant: 'success',
        title: `Saved cap for ${target.scopeName}`,
        description: `${
          monthlyUncapped
            ? 'No monthly cap at this level'
            : mLimit === 0
              ? `Paused at ${formatDisplayCurrency(0, { decimals: 0 })}`
              : `Monthly cap ${formatDisplayCurrency(mLimit, { decimals: 0 })}`
        }${dLimit !== null ? ` · Daily cap ${formatDisplayCurrency(dLimit, { decimals: 0 })}` : ''}${
          enforcementMode === 'shadow' ? ' · Log only' : ''
        }. Takes effect on new requests right away.`,
      });
      onSaved();
      onClose();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not save budget cap. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return {
    monthlyUsdLimit,
    setMonthlyUsdLimit,
    monthlyUncapped,
    setMonthlyUncapped,
    dailyUsdLimit,
    setDailyUsdLimit,
    alertPct1,
    setAlertPct1,
    alertPct2,
    setAlertPct2,
    downgradePct,
    setDowngradePct,
    hardStopPct,
    setHardStopPct,
    tpmLimit,
    setTpmLimit,
    rpmLimit,
    setRpmLimit,
    maxParallelRequests,
    setMaxParallelRequests,
    restrictModels,
    setRestrictModels,
    allowedModelIds,
    setAllowedModelIds,
    allowedMcpServers,
    setAllowedMcpServers,
    allowedMcpDraft,
    setAllowedMcpDraft,
    blockedMcpServers,
    setBlockedMcpServers,
    blockedMcpDraft,
    setBlockedMcpDraft,
    blockedTools,
    setBlockedTools,
    blockedToolsDraft,
    setBlockedToolsDraft,
    maxToolSchemaEstTokens,
    setMaxToolSchemaEstTokens,
    maxInputTokensPerRequest,
    setMaxInputTokensPerRequest,
    maxCostUsdPerRequest,
    setMaxCostUsdPerRequest,
    downgradeMap,
    setDowngradeMap,
    enforcementMode,
    setEnforcementMode,
    saving,
    formError,
    modelLabel,
    frontierModels,
    fallbackOptions,
    enabledCatalogModels,
    activeAncestorConstraints,
    ancestorBlockedByMap,
    ancestorPermittedModelIds,
    effectiveAllowedModelIds,
    previewEffectiveLimit,
    previewPct,
    projectedStatus,
    exceedsParent,
    moreLimitsCount,
    toggleAllowedModel,
    handleSubmit,
  };
}

export type PolicyForm = ReturnType<typeof usePolicyForm>;
