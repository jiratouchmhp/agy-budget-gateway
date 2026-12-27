import { useContext, useEffect, useMemo, useState } from 'react';
import {
  DEFAULT_DOWNGRADE_MAP,
  isModelConnectionComplete,
  isModelSelectableForRouting,
  isModelVisibleToUser,
  pickCheapestEconomyModel,
  resolveEffectiveMemberAllowance,
  type AllowanceSource,
  type BudgetEnforcementMode,
  type BudgetPolicy,
  type BudgetStatus,
  type EffectiveMemberAllowance,
  type ModelCatalogEntry,
  type ScopeType,
} from '@agy/shared';
import { upsertBudgetPolicy } from '../../../api/client';
import { SessionContext } from '../../../session';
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
  dailySpendUsd?: number;
  activeTopupUsd: number;
  parentLimitUsd?: number | null;
  /** Spend per day this month, when the page has already loaded it. */
  trend?: SpendTrend;
  ancestorAllowedModels?: Array<{ scopeLabel: string; allowedModels: string[] }>;
  /** Optional pre-resolved parent/inherited allowance baseline (falls back to SessionContext tree). */
  inheritedAllowance?: EffectiveMemberAllowance;
  /** Optional parent identifiers used to resolve team/BU inheritance automatically. */
  buId?: string;
  teamId?: string;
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
  const session = useContext(SessionContext);
  const [monthlyUsdLimit, setMonthlyUsdLimit] = useState(() =>
    target ? String(target.policy.monthlyUsdLimit) : '0',
  );
  const [monthlyUncapped, setMonthlyUncapped] = useState(() =>
    target ? Boolean(target.policy.monthlyUncapped) : false,
  );
  const [dailyUsdLimit, setDailyUsdLimit] = useState(() =>
    target?.scopeType === 'user' &&
    target.policy.dailyUsdLimit !== null &&
    target.policy.dailyUsdLimit !== undefined
      ? String(target.policy.dailyUsdLimit)
      : '',
  );
  const [allowanceSource, setAllowanceSource] = useState<AllowanceSource>(() =>
    target?.policy.allowanceSource === 'custom' ? 'custom' : 'inherited',
  );
  const [memberDefaultMode, setMemberDefaultMode] = useState<'inherit' | 'custom'>('inherit');
  const [memberDailyUsdLimit, setMemberDailyUsdLimit] = useState('');
  const [memberMonthlyUsdLimit, setMemberMonthlyUsdLimit] = useState('');
  const [memberMonthlyUncapped, setMemberMonthlyUncapped] = useState(false);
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

  const inheritedAllowance = useMemo<EffectiveMemberAllowance>(() => {
    if (target?.inheritedAllowance) return target.inheritedAllowance;
    const org = session?.tree?.organizations[0] ?? null;
    if (!target) {
      return resolveEffectiveMemberAllowance({ orgPolicy: org?.policy });
    }
    if (target.scopeType === 'org') {
      return resolveEffectiveMemberAllowance({
        orgPolicy: target.policy,
        scopeNames: { orgName: target.scopeName, orgId: target.scopeId },
      });
    }
    if (target.scopeType === 'bu') {
      return resolveEffectiveMemberAllowance({
        orgPolicy: org?.policy,
        scopeNames: { orgName: org?.name ?? 'Company default', orgId: org?.orgId ?? null },
      });
    }
    if (target.scopeType === 'team') {
      const parentBu =
        org?.businessUnits.find(
          (b) => b.buId === target.buId || b.teams.some((t) => t.teamId === target.scopeId),
        ) ?? null;
      return resolveEffectiveMemberAllowance({
        buPolicy: parentBu?.policy,
        orgPolicy: org?.policy,
        scopeNames: {
          orgName: org?.name ?? 'Company default',
          orgId: org?.orgId ?? null,
          buName: parentBu?.name ?? null,
          buId: parentBu?.buId ?? null,
        },
      });
    }
    const parentTeam =
      org?.businessUnits
        .flatMap((b) => b.teams)
        .find((t) => t.teamId === target.teamId || t.users.some((u) => u.userId === target.scopeId)) ??
      null;
    const parentBu =
      org?.businessUnits.find((b) => b.buId === (target.buId ?? parentTeam?.buId)) ?? null;
    return resolveEffectiveMemberAllowance({
      userPolicy: target.policy,
      teamPolicy: parentTeam?.policy,
      buPolicy: parentBu?.policy,
      orgPolicy: org?.policy,
      scopeNames: {
        orgName: org?.name ?? 'Company default',
        orgId: org?.orgId ?? null,
        buName: parentBu?.name ?? null,
        buId: parentBu?.buId ?? null,
        teamName: parentTeam?.name ?? null,
        teamId: parentTeam?.teamId ?? null,
      },
    });
  }, [target, session?.tree]);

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
    setAllowanceSource(target.policy.allowanceSource === 'custom' ? 'custom' : 'inherited');

    const hasCustomMemberDefaults =
      target.policy.defaultMemberDailyUsdLimit != null ||
      target.policy.defaultMemberMonthlyUsdLimit != null ||
      target.policy.defaultMemberMonthlyUncapped === true;

    if (target.scopeType === 'org') {
      const orgMemberUncapped =
        target.policy.defaultMemberMonthlyUncapped === true ||
        (target.policy.defaultMemberMonthlyUncapped !== false &&
          inheritedAllowance.inheritedMonthlyUncapped);
      setMemberDefaultMode('custom');
      setMemberDailyUsdLimit(
        target.policy.defaultMemberDailyUsdLimit !== null &&
          target.policy.defaultMemberDailyUsdLimit !== undefined
          ? String(target.policy.defaultMemberDailyUsdLimit)
          : inheritedAllowance.inheritedDailyUsdLimit !== null
            ? String(inheritedAllowance.inheritedDailyUsdLimit)
            : '',
      );
      setMemberMonthlyUncapped(orgMemberUncapped);
      setMemberMonthlyUsdLimit(
        orgMemberUncapped
          ? ''
          : target.policy.defaultMemberMonthlyUsdLimit !== null &&
              target.policy.defaultMemberMonthlyUsdLimit !== undefined
            ? String(target.policy.defaultMemberMonthlyUsdLimit)
            : String(inheritedAllowance.inheritedMonthlyUsdLimit),
      );
    } else if (target.scopeType === 'bu' || target.scopeType === 'team') {
      const scopeMemberUncapped = hasCustomMemberDefaults
        ? target.policy.defaultMemberMonthlyUncapped !== false &&
          (target.policy.defaultMemberMonthlyUsdLimit === null ||
            target.policy.defaultMemberMonthlyUsdLimit === undefined ||
            target.policy.defaultMemberMonthlyUsdLimit <= 0)
        : inheritedAllowance.inheritedMonthlyUncapped;
      setMemberDefaultMode(hasCustomMemberDefaults ? 'custom' : 'inherit');
      setMemberDailyUsdLimit(
        target.policy.defaultMemberDailyUsdLimit !== null &&
          target.policy.defaultMemberDailyUsdLimit !== undefined
          ? String(target.policy.defaultMemberDailyUsdLimit)
          : inheritedAllowance.inheritedDailyUsdLimit !== null
            ? String(inheritedAllowance.inheritedDailyUsdLimit)
            : '',
      );
      setMemberMonthlyUncapped(scopeMemberUncapped);
      setMemberMonthlyUsdLimit(
        scopeMemberUncapped
          ? ''
          : target.policy.defaultMemberMonthlyUsdLimit !== null &&
              target.policy.defaultMemberMonthlyUsdLimit !== undefined
            ? String(target.policy.defaultMemberMonthlyUsdLimit)
            : String(inheritedAllowance.inheritedMonthlyUsdLimit),
      );
    } else {
      setMemberDefaultMode('inherit');
      setMemberDailyUsdLimit('');
      setMemberMonthlyUsdLimit('');
      setMemberMonthlyUncapped(true);
    }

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

  const parsedDailyRaw = dailyUsdLimit.trim() === '' ? null : Number(dailyUsdLimit);
  const previewDailyLimit =
    target?.scopeType === 'user' && parsedDailyRaw !== null && Number.isFinite(parsedDailyRaw)
      ? Math.max(0, parsedDailyRaw) + (target.activeTopupUsd ?? 0)
      : null;
  const previewDailyPct =
    previewDailyLimit === null
      ? null
      : previewDailyLimit === 0
        ? 100
        : Number((((target?.dailySpendUsd ?? 0) / previewDailyLimit) * 100).toFixed(3));

  const projectedStatus: BudgetStatus = useMemo(() => {
    const hs = Number(hardStopPct) || 100;
    const dg = Number(downgradePct) || 90;
    const a1 = Number(alertPct1) || 70;
    const statusFor = (limit: number | null, pct: number | null): BudgetStatus => {
      if (limit === null || pct === null) return 'healthy';
      if (limit === 0 || pct >= hs) return 'blocked';
      if (pct >= dg) return 'downgraded';
      if (pct >= a1) return 'alert';
      return 'healthy';
    };
    const rank: Record<BudgetStatus, number> = { healthy: 0, alert: 1, downgraded: 2, blocked: 3 };
    const dailySt = statusFor(previewDailyLimit, previewDailyPct);
    const monthlySt = monthlyUncapped ? 'healthy' : statusFor(previewEffectiveLimit, previewPct);
    return rank[dailySt] >= rank[monthlySt] ? dailySt : monthlySt;
  }, [monthlyUncapped, previewEffectiveLimit, previewPct, previewDailyLimit, previewDailyPct, alertPct1, downgradePct, hardStopPct]);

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

  function selectUserAllowanceMode(next: AllowanceSource) {
    setAllowanceSource(next);
    if (next === 'inherited') {
      setMonthlyUncapped(inheritedAllowance.inheritedMonthlyUncapped);
      setMonthlyUsdLimit(String(inheritedAllowance.inheritedMonthlyUsdLimit));
      setDailyUsdLimit(
        inheritedAllowance.inheritedDailyUsdLimit !== null
          ? String(inheritedAllowance.inheritedDailyUsdLimit)
          : '',
      );
    }
  }

  function resetUserAllowanceToDefault() {
    selectUserAllowanceMode('inherited');
  }

  function selectMemberDefaultMode(next: 'inherit' | 'custom') {
    setMemberDefaultMode(next);
    if (next === 'custom' && memberMonthlyUsdLimit.trim() === '' && !memberMonthlyUncapped) {
      setMemberMonthlyUncapped(inheritedAllowance.inheritedMonthlyUncapped);
      setMemberMonthlyUsdLimit(String(inheritedAllowance.inheritedMonthlyUsdLimit));
      if (memberDailyUsdLimit.trim() === '' && inheritedAllowance.inheritedDailyUsdLimit !== null) {
        setMemberDailyUsdLimit(String(inheritedAllowance.inheritedDailyUsdLimit));
      }
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!target) return;
    setFormError(null);

    const isInheritedUser = target.scopeType === 'user' && allowanceSource === 'inherited';
    const effectiveMonthlyUncapped = isInheritedUser
      ? inheritedAllowance.inheritedMonthlyUncapped
      : monthlyUncapped;
    const mLimit = isInheritedUser
      ? inheritedAllowance.inheritedMonthlyUsdLimit
      : Number(monthlyUsdLimit);
    const dLimit =
      target.scopeType === 'user'
        ? isInheritedUser
          ? inheritedAllowance.inheritedDailyUsdLimit
          : dailyUsdLimit.trim() !== ''
            ? Number(dailyUsdLimit)
            : null
        : null;

    let defaultMemberDailyPayload: number | null | undefined = undefined;
    let defaultMemberMonthlyPayload: number | null | undefined = undefined;
    let defaultMemberMonthlyUncappedPayload: boolean | null | undefined = undefined;

    if (target.scopeType === 'org' || target.scopeType === 'bu' || target.scopeType === 'team') {
      if (target.scopeType !== 'org' && memberDefaultMode === 'inherit') {
        defaultMemberDailyPayload = null;
        defaultMemberMonthlyPayload = null;
        defaultMemberMonthlyUncappedPayload = null;
      } else {
        const parsedMemberDaily =
          memberDailyUsdLimit.trim() === '' ? null : Number(memberDailyUsdLimit);
        const parsedMemberMonthly = memberMonthlyUncapped
          ? null
          : memberMonthlyUsdLimit.trim() === ''
            ? null
            : Number(memberMonthlyUsdLimit);

        if (parsedMemberDaily !== null && (!Number.isFinite(parsedMemberDaily) || parsedMemberDaily < 0)) {
          setFormError('Default developer daily allowance must be $0 or higher.');
          return;
        }
        if (
          parsedMemberMonthly !== null &&
          (!Number.isFinite(parsedMemberMonthly) || parsedMemberMonthly < 0)
        ) {
          setFormError('Default developer monthly allowance must be $0 or higher.');
          return;
        }
        if (target.scopeType === 'org' && !memberMonthlyUncapped && parsedMemberMonthly === null) {
          setFormError('Enter a monthly default allowance for developers, or mark it uncapped.');
          return;
        }
        if (
          target.scopeType !== 'org' &&
          parsedMemberDaily === null &&
          parsedMemberMonthly === null &&
          !memberMonthlyUncapped
        ) {
          setFormError('Enter a custom daily or monthly developer allowance, or switch back to Inherit from parent.');
          return;
        }
        defaultMemberDailyPayload = parsedMemberDaily;
        defaultMemberMonthlyPayload = parsedMemberMonthly;
        defaultMemberMonthlyUncappedPayload = memberMonthlyUncapped;
      }
    }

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

    if (!effectiveMonthlyUncapped && (!Number.isFinite(mLimit) || mLimit < 0)) {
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
        'Thresholds must increase in order: First alert ≤ Second alert ≤ Downgrade ≤ Hard stop.',
      );
      return;
    }
    if (restrictModels && allowedModelIds.length === 0) {
      setFormError(
        'Select at least one allowed model, or switch back to inheriting from parent.',
      );
      return;
    }

    setSaving(true);
    try {
      await upsertBudgetPolicy(target.scopeType, target.scopeId, {
        monthlyUsdLimit: effectiveMonthlyUncapped ? 0 : mLimit,
        monthlyUncapped: effectiveMonthlyUncapped,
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
        ...(target.scopeType === 'user'
          ? { allowanceSource }
          : {
              defaultMemberDailyUsdLimit: defaultMemberDailyPayload,
              defaultMemberMonthlyUsdLimit: defaultMemberMonthlyPayload,
              defaultMemberMonthlyUncapped: defaultMemberMonthlyUncappedPayload,
            }),
      });
      pushToast({
        variant: 'success',
        title: `Saved cap for ${target.scopeName}`,
        description: `${
          target.scopeType === 'user' && effectiveMonthlyUncapped
            ? dLimit === null
              ? 'No daily cap set'
              : dLimit === 0
                ? `Paused at ${formatDisplayCurrency(0, { decimals: 0 })}/day`
                : `Daily allowance ${formatDisplayCurrency(dLimit, { decimals: 0 })}/day`
            : `${
                effectiveMonthlyUncapped
                  ? 'Uncapped at this level'
                  : mLimit === 0
                    ? `Paused at ${formatDisplayCurrency(0, { decimals: 0 })}`
                    : `Monthly cap ${formatDisplayCurrency(mLimit, { decimals: 0 })}`
              }${dLimit !== null ? ` · Daily cap ${formatDisplayCurrency(dLimit, { decimals: 0 })}` : ''}`
        }${enforcementMode === 'shadow' ? ' · Monitor only' : ''}. Takes effect immediately.`,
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
    allowanceSource,
    selectUserAllowanceMode,
    resetUserAllowanceToDefault,
    inheritedAllowance,
    memberDefaultMode,
    selectMemberDefaultMode,
    memberDailyUsdLimit,
    setMemberDailyUsdLimit,
    memberMonthlyUsdLimit,
    setMemberMonthlyUsdLimit,
    memberMonthlyUncapped,
    setMemberMonthlyUncapped,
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
    previewDailyLimit,
    previewDailyPct,
    projectedStatus,
    exceedsParent,
    moreLimitsCount,
    toggleAllowedModel,
    handleSubmit,
  };
}

export type PolicyForm = ReturnType<typeof usePolicyForm>;
