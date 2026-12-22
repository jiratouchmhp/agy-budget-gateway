import { useEffect, useMemo, useState } from 'react';
import type {
  BudgetEnforcementMode,
  BudgetPolicy,
  BudgetStatus,
  ModelCatalogEntry,
  ScopeType,
} from '@agy/shared';
import { DEFAULT_DOWNGRADE_MAP } from '@agy/shared';
import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  DollarSign,
  Flame,
  Gauge,
  Layers,
  Save,
  ShieldCheck,
  Wrench,
  X,
} from 'lucide-react';
import { upsertBudgetPolicy } from '../api/client';
import { formatCurrency, formatScopeLabel, formatSpendPrecise } from '../utils/format';
import { BudgetBar } from './BudgetBar';
import { PropertyGridRow } from './preline/PrelinePrimitives';
import { SlideOverDrawer } from './SlideOverDrawer';
import { BudgetStatusTag, StatusTag } from './StatusTag';
import { useToast } from './ToastProvider';

export interface PolicyTarget {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  policy: BudgetPolicy;
  monthlySpendUsd: number;
  activeTopupUsd: number;
  parentLimitUsd?: number | null;
  ancestorAllowedModels?: Array<{ scopeLabel: string; allowedModels: string[] }>;
}

interface PolicyDrawerProps {
  target: PolicyTarget | null;
  models: ModelCatalogEntry[];
  orgTimezone?: string;
  operatorEmail?: string | null;
  onClose: () => void;
  onSaved: () => void;
}

function parseGovernanceList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[,\n]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

interface ChipListInputProps {
  id: string;
  label: string;
  placeholder: string;
  hint: string;
  items: string[];
  draft: string;
  onDraftChange: (next: string) => void;
  onItemsChange: (next: string[]) => void;
  tone?: 'neutral' | 'blocked';
}

function ChipListInput({
  id,
  label,
  placeholder,
  hint,
  items,
  draft,
  onDraftChange,
  onItemsChange,
  tone = 'neutral',
}: ChipListInputProps) {
  function commitDraft(rawValue: string) {
    const tokens = parseGovernanceList(rawValue);
    if (tokens.length === 0) {
      onDraftChange('');
      return;
    }
    onItemsChange(Array.from(new Set([...items, ...tokens])));
    onDraftChange('');
  }

  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="ledger-label">
        {label}
      </label>
      <div className="rounded-lg border border-line bg-card p-2 transition-colors focus-within:border-plot">
        {items.length > 0 ? (
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {items.map((chip) => (
              <span
                key={chip}
                className={
                  tone === 'blocked'
                    ? 'inline-flex items-center gap-1 rounded-full border border-status-blocked-border bg-status-blocked-bg/70 px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-status-blocked'
                    : 'inline-flex items-center gap-1 rounded-full border border-line bg-well px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-ink'
                }
              >
                <span className="max-w-[200px] truncate">{chip}</span>
                <button
                  type="button"
                  aria-label={`Remove ${chip}`}
                  onClick={() => onItemsChange(items.filter((x) => x !== chip))}
                  className="rounded-full p-0.5 transition-colors hover:bg-black/10 dark:hover:bg-white/10"
                >
                  <X className="size-2.5" strokeWidth={2.2} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <input
          id={id}
          type="text"
          value={draft}
          placeholder={items.length > 0 ? 'Add another (comma or Enter)…' : placeholder}
          onChange={(e) => {
            const val = e.target.value;
            if (val.includes(',')) {
              const parts = val.split(',');
              const remainder = parts.pop() ?? '';
              const added = parts.map((p) => p.trim()).filter(Boolean);
              if (added.length > 0) {
                onItemsChange(Array.from(new Set([...items, ...added])));
              }
              onDraftChange(remainder);
            } else {
              onDraftChange(val);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitDraft(draft);
            } else if (e.key === 'Backspace' && draft === '' && items.length > 0) {
              onItemsChange(items.slice(0, -1));
            }
          }}
          onBlur={() => {
            if (draft.trim()) commitDraft(draft);
          }}
          className="w-full bg-transparent px-1 py-0.5 font-mono-tabular text-xs text-ink placeholder:text-muted focus:outline-none"
        />
      </div>
      <p className="ledger-hint">{hint}</p>
    </div>
  );
}

export function PolicyDrawer({
  target,
  models,
  orgTimezone = 'UTC',
  onClose,
  onSaved,
}: PolicyDrawerProps) {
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
  const [showMcpGuardrails, setShowMcpGuardrails] = useState(false);
  const [downgradeMap, setDowngradeMap] = useState<Record<string, string>>({});
  const [enforcementMode, setEnforcementMode] = useState<BudgetEnforcementMode>('enforce');
  const [showAdvancedMap, setShowAdvancedMap] = useState(false);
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
    setShowMcpGuardrails(
      existingAllowedMcp.length > 0 ||
        existingBlockedMcp.length > 0 ||
        existingBlockedTools.length > 0 ||
        target.policy.maxToolSchemaEstTokens != null ||
        target.policy.maxInputTokensPerRequest != null ||
        target.policy.maxCostUsdPerRequest != null,
    );
    setDowngradeMap({
      ...DEFAULT_DOWNGRADE_MAP,
      ...(target.policy.downgradeMap ?? {}),
    });
    setEnforcementMode(target.policy.enforcementMode === 'shadow' ? 'shadow' : 'enforce');
    setShowAdvancedMap(false);
    setFormError(null);
  }, [target]);

  const frontierModels = useMemo(() => {
    const fromCatalog = models.filter((m) => m.tier === 'pro' || m.tier === 'frontier');
    if (fromCatalog.length > 0) return fromCatalog.map((m) => m.modelId);
    return Object.keys(DEFAULT_DOWNGRADE_MAP);
  }, [models]);

  const fallbackOptions = useMemo(() => {
    const flash = models.filter((m) => m.tier === 'flash' || m.tier === 'flash_lite');
    const ids =
      flash.length > 0
        ? flash.map((m) => m.modelId)
        : ['gemini-4-hydrogen', 'claude-haiku-5-5'];
    return Array.from(new Set(ids));
  }, [models]);

  const enabledCatalogModels = useMemo(() => models.filter((m) => m.enabled), [models]);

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
      ? Number((((target?.monthlySpendUsd ?? 0) / previewEffectiveLimit) * 100).toFixed(1))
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
      new Set([...allowedMcpServers, ...parseGovernanceList(allowedMcpDraft)]),
    );
    const finalBlockedMcp = Array.from(
      new Set([...blockedMcpServers, ...parseGovernanceList(blockedMcpDraft)]),
    );
    const finalBlockedTools = Array.from(
      new Set([...blockedTools, ...parseGovernanceList(blockedToolsDraft)]),
    );
    const parsedMaxToolSchema =
      maxToolSchemaEstTokens.trim() !== '' ? Math.round(Number(maxToolSchemaEstTokens)) : null;
    const parsedMaxInputTokens =
      maxInputTokensPerRequest.trim() !== '' ? Math.round(Number(maxInputTokensPerRequest)) : null;
    const parsedMaxCostUsd =
      maxCostUsdPerRequest.trim() !== '' ? Number(maxCostUsdPerRequest) : null;

    if (!Number.isFinite(mLimit) || mLimit < 0) {
      setFormError('Monthly USD limit must be a non-negative number.');
      return;
    }
    if (dLimit !== null && (!Number.isFinite(dLimit) || dLimit < 0)) {
      setFormError('Daily USD guardrail must be a non-negative number.');
      return;
    }
    if (parsedTpm !== null && (!Number.isFinite(parsedTpm) || parsedTpm < 1000)) {
      setFormError('LiteLLM TPM limit must be at least 1,000 tokens/min (or empty for unlimited).');
      return;
    }
    if (parsedRpm !== null && (!Number.isFinite(parsedRpm) || parsedRpm < 1)) {
      setFormError('LiteLLM RPM limit must be at least 1 request/min (or empty for unlimited).');
      return;
    }
    if (parsedParallel !== null && (!Number.isFinite(parsedParallel) || parsedParallel < 1)) {
      setFormError('Max parallel requests must be at least 1 (or empty for unlimited).');
      return;
    }
    if (
      parsedMaxToolSchema !== null &&
      (!Number.isFinite(parsedMaxToolSchema) || parsedMaxToolSchema < 0 || parsedMaxToolSchema > 10_000_000)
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
      setFormError('Max cost USD per request must be between 0 and 100,000.');
      return;
    }
    if (!(a1 <= a2 && a2 <= dg && dg <= hs)) {
      setFormError('Thresholds must be ordered: Alert 1 ≤ Alert 2 ≤ Downgrade ≤ Hard Stop.');
      return;
    }
    if (restrictModels && allowedModelIds.length === 0) {
      setFormError(
        'Select at least one allowed model when restricting access, or switch back to "Inherit all enabled models".',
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
        title: `Budget policy saved for ${target.scopeName}`,
        description: `${
          monthlyUncapped
            ? 'Uncapped at this scope'
            : mLimit === 0
              ? 'Frozen ($0 hard stop)'
              : `Monthly ceiling ${formatCurrency(mLimit, 2)}`
        }${dLimit !== null ? ` · Daily cap ${formatCurrency(dLimit, 2)}` : ''}${
          enforcementMode === 'shadow' ? ' · Shadow Mode (Dry-Run)' : ''
        }${
          parsedTpm || parsedRpm || parsedParallel ? ' · LiteLLM velocity synced' : ''
        }.`,
      });
      onSaved();
      onClose();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save budget policy');
    } finally {
      setSaving(false);
    }
  }

  return (
    <SlideOverDrawer
      open={target !== null}
      onClose={onClose}
      title={target ? `Edit Budget Policy — ${target.scopeName}` : 'Edit Budget Policy'}
      subtitle={
        target
          ? `${formatScopeLabel(target.scopeType)} (${target.scopeId}) · Persists to DB & syncs to Redis`
          : undefined
      }
      testId="policy-drawer"
      footer={
        <>
          <button
            type="button"
            id="policy-cancel-btn"
            onClick={onClose}
            className="ledger-btn-secondary"
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="submit"
            form="policy-editor-form"
            id="policy-save-btn"
            data-testid="policy-save-btn"
            className="ledger-btn-primary"
            disabled={saving}
          >
            <Save className="size-3.5" strokeWidth={1.75} />
            {saving ? 'Saving Policy…' : 'Save & Sync Policy'}
          </button>
        </>
      }
    >
      {target ? (
        <form id="policy-editor-form" onSubmit={handleSubmit} className="space-y-6">
          {/* Preline CRM Notion-Style PropertyGridRow Summary Header */}
          <div className="rounded-xl border border-line bg-paper/60 px-4 py-1.5">
            <PropertyGridRow icon={<Layers className="size-3.5" />} label="Scope">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded border border-line bg-card px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-medium text-mid uppercase">
                  {formatScopeLabel(target.scopeType)}
                </span>
                <span className="truncate font-medium text-ink">{target.scopeName}</span>
                <code className="font-mono-tabular text-[11px] text-muted">{target.scopeId}</code>
              </div>
            </PropertyGridRow>
            <PropertyGridRow icon={<Flame className="size-3.5" />} label="Current Burn">
              <div className="flex flex-wrap items-center gap-2 font-mono-tabular">
                <span className="font-semibold text-ink">
                  {formatSpendPrecise(target.monthlySpendUsd)}
                </span>
                <span className="text-[11.5px] text-muted">MTD</span>
                {target.activeTopupUsd > 0 ? (
                  <span className="rounded-full border border-status-healthy-border bg-positive-soft px-2 py-0.5 text-[10.5px] font-medium text-positive">
                    +{formatCurrency(target.activeTopupUsd, 2)} top-up
                  </span>
                ) : null}
              </div>
            </PropertyGridRow>
            <PropertyGridRow icon={<DollarSign className="size-3.5" />} label="Monthly Cap">
              <div className="flex flex-wrap items-center gap-2 font-mono-tabular">
                <span className="font-semibold text-ink">
                  {monthlyUncapped
                    ? 'Uncapped'
                    : previewEffectiveLimit === 0
                      ? '$0.00 (Hard-stop freeze)'
                      : formatCurrency(previewEffectiveLimit, 2)}
                </span>
                {!monthlyUncapped && previewEffectiveLimit > 0 ? (
                  <span className="rounded-full bg-well px-2 py-0.5 text-[11px] font-medium text-mid">
                    {previewPct.toFixed(1)}% projected
                  </span>
                ) : null}
              </div>
            </PropertyGridRow>
            <PropertyGridRow
              icon={<ShieldCheck className="size-3.5" />}
              label="Guardrail Status"
            >
              <div className="flex flex-wrap items-center gap-2">
                {monthlyUncapped ? (
                  <StatusTag label="Uncapped" tone="neutral" />
                ) : (
                  <BudgetStatusTag status={projectedStatus} />
                )}
                {enforcementMode === 'shadow' ? (
                  <StatusTag label="Shadow (Dry-Run)" tone="alert" mono />
                ) : null}
                <span className="font-mono-tabular text-[11px] text-muted">
                  {alertPct1 || 70}/{alertPct2 || 85}/{downgradePct || 90}/{hardStopPct || 100}%
                </span>
              </div>
            </PropertyGridRow>
          </div>

          {/* Live Projected Impact Bar */}
          <div className="rounded-xl border border-line bg-card p-4">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-xs font-medium text-mid">Projected Monthly Utilization</span>
              <span className="font-mono-tabular text-xs font-semibold text-ink">
                {monthlyUncapped
                  ? `${formatCurrency(target.monthlySpendUsd, 2)} · Uncapped at this scope`
                  : previewEffectiveLimit === 0
                    ? `${formatCurrency(target.monthlySpendUsd, 2)} / $0.00 (Hard-stop freeze)`
                    : `${formatCurrency(target.monthlySpendUsd, 2)} / ${formatCurrency(previewEffectiveLimit, 2)} (${previewPct.toFixed(1)}%)`}
              </span>
            </div>
            <div className="mt-2.5">
              {monthlyUncapped ? (
                <div
                  aria-label="Uncapped monthly budget"
                  className="h-2 w-full rounded-full bg-well"
                />
              ) : (
                <BudgetBar
                  utilizationPct={previewPct}
                  status={projectedStatus}
                  alertPct1={Number(alertPct1) || 70}
                  alertPct2={Number(alertPct2) || 85}
                  downgradePct={Number(downgradePct) || 90}
                  hardStopPct={Number(hardStopPct) || 100}
                  showTicks
                  showTickLabels
                />
              )}
            </div>
            {target.activeTopupUsd > 0 ? (
              <p className="mt-2 font-mono-tabular text-[11px] text-positive">
                Includes active temporary top-up: +{formatCurrency(target.activeTopupUsd, 2)}
              </p>
            ) : null}
          </div>

          {formError ? (
            <div
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked"
            >
              {formError}
            </div>
          ) : null}

          {/* Dollar Ceilings */}
          <section className="space-y-4 border-t border-line pt-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold tracking-[0.05em] text-muted uppercase">
                Financial Spend Ceilings (USD · Redis Lua)
              </h3>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setAlertPct1('70');
                    setAlertPct2('85');
                    setDowngradePct('90');
                    setHardStopPct('100');
                  }}
                  className="rounded-md border border-line bg-card px-2 py-0.5 text-[10.5px] font-medium text-mid transition-colors hover:border-plot hover:text-plot"
                >
                  Enterprise Strict
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAlertPct1('60');
                    setAlertPct2('75');
                    setDowngradePct('80');
                    setHardStopPct('100');
                  }}
                  className="rounded-md border border-line bg-card px-2 py-0.5 text-[10.5px] font-medium text-mid transition-colors hover:border-plot hover:text-plot"
                >
                  Early Downgrade
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAlertPct1('80');
                    setAlertPct2('95');
                    setDowngradePct('100');
                    setHardStopPct('100');
                  }}
                  className="rounded-md border border-line bg-card px-2 py-0.5 text-[10.5px] font-medium text-mid transition-colors hover:border-plot hover:text-plot"
                >
                  Alerts + Hard Cap
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="policy-monthly-limit" className="ledger-label">
                    Monthly Ceiling (USD)
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-mid">
                    <input
                      id="policy-monthly-uncapped"
                      type="checkbox"
                      checked={monthlyUncapped}
                      onChange={(e) => setMonthlyUncapped(e.target.checked)}
                      className="rounded border-line accent-plot"
                    />
                    Uncapped
                  </label>
                </div>
                <input
                  id="policy-monthly-limit"
                  data-testid="policy-monthly-limit"
                  type="number"
                  step="0.01"
                  min="0"
                  required={!monthlyUncapped}
                  disabled={monthlyUncapped}
                  value={monthlyUncapped ? '' : monthlyUsdLimit}
                  placeholder={monthlyUncapped ? 'No cap at this scope' : '0.00'}
                  onChange={(e) => setMonthlyUsdLimit(e.target.value)}
                  className="ledger-input font-mono-tabular disabled:bg-well disabled:text-muted"
                />
                <p className="ledger-hint">
                  {monthlyUncapped
                    ? 'No monthly ceiling at this level — parent & child ceilings remain active.'
                    : 'Set $0 to freeze this scope immediately (100% hard stop). Check Uncapped to inherit parent caps only.'}
                </p>
                {exceedsParent ? (
                  <p className="mt-1.5 rounded-lg border border-status-alert-border bg-status-alert-bg/60 px-2.5 py-1.5 text-[11px] text-status-alert">
                    Child cap exceeds parent ceiling ({formatCurrency(target.parentLimitUsd ?? 0, 0)}
                    ) — requests will still stop at the parent cap.
                  </p>
                ) : null}
              </div>

              {target.scopeType === 'user' ? (
                <div>
                  <label htmlFor="policy-daily-limit" className="ledger-label">
                    Daily Loop Cap (USD)
                  </label>
                  <input
                    id="policy-daily-limit"
                    data-testid="policy-daily-limit"
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder="e.g. 25.00"
                    value={dailyUsdLimit}
                    onChange={(e) => setDailyUsdLimit(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    Per-engineer circuit breaker (`user_daily`) that stops runaway loops overnight.
                  </p>
                </div>
              ) : (
                <div className="rounded-lg border border-line bg-paper/60 p-3 text-[11.5px] leading-relaxed text-mid">
                  <strong className="font-semibold text-ink">Scope Rule:</strong>{' '}
                  {target.scopeType === 'org'
                    ? 'Organization monthly USD is the CFO hard ceiling across all BUs.'
                    : target.scopeType === 'bu'
                      ? 'Business Unit monthly USD governs Cost-Center allocation.'
                      : 'Team monthly USD pools member spend. Daily loop caps apply at the User level; use LiteLLM TPM/RPM below for team burst protection.'}
                </div>
              )}
            </div>
          </section>

          {/* LiteLLM Native Velocity Guardrails (Team & User scopes only) */}
          {target.scopeType === 'team' || target.scopeType === 'user' ? (
            <section
              className="space-y-3 border-t border-line pt-5"
              data-testid="policy-litellm-velocity"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Gauge className="size-3.5 text-plot" strokeWidth={1.75} />
                  <h3 className="text-xs font-semibold tracking-[0.05em] text-muted uppercase">
                    Token &amp; Request Velocity (Native LiteLLM OSS)
                  </h3>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      if (target.scopeType === 'team') {
                        setTpmLimit('4000000');
                        setRpmLimit('300');
                        setMaxParallelRequests('25');
                      } else {
                        setTpmLimit('500000');
                        setRpmLimit('60');
                        setMaxParallelRequests('5');
                      }
                    }}
                    className="rounded-md border border-line bg-card px-2 py-0.5 text-[10.5px] font-medium text-mid transition-colors hover:border-plot hover:text-plot"
                  >
                    {target.scopeType === 'team'
                      ? 'Team Preset (4M TPM)'
                      : 'Dev Preset (500K TPM)'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setTpmLimit('');
                      setRpmLimit('');
                      setMaxParallelRequests('');
                    }}
                    className="rounded-md border border-line bg-card px-2 py-0.5 text-[10.5px] font-medium text-muted transition-colors hover:text-ink"
                  >
                    Unlimited
                  </button>
                </div>
              </div>
              <p className="text-[11.5px] text-muted">
                Synced directly to LiteLLM{' '}
                <code className="font-mono-tabular text-mid">
                  {target.scopeType === 'team' ? '/team/update' : '/key/update'}
                </code>{' '}
                (Redis-backed). Leave blank for unlimited burst throughput.
              </p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label htmlFor="policy-tpm-limit" className="ledger-label">
                    Tokens / Min (TPM)
                  </label>
                  <input
                    id="policy-tpm-limit"
                    data-testid="policy-tpm-limit"
                    type="number"
                    min="1000"
                    step="1"
                    placeholder="Unlimited"
                    value={tpmLimit}
                    onChange={(e) => setTpmLimit(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div>
                  <label htmlFor="policy-rpm-limit" className="ledger-label">
                    Requests / Min (RPM)
                  </label>
                  <input
                    id="policy-rpm-limit"
                    data-testid="policy-rpm-limit"
                    type="number"
                    min="1"
                    step="1"
                    placeholder="Unlimited"
                    value={rpmLimit}
                    onChange={(e) => setRpmLimit(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div>
                  <label htmlFor="policy-parallel-limit" className="ledger-label">
                    Max Parallel
                  </label>
                  <input
                    id="policy-parallel-limit"
                    data-testid="policy-parallel-limit"
                    type="number"
                    min="1"
                    step="1"
                    placeholder="Unlimited"
                    value={maxParallelRequests}
                    onChange={(e) => setMaxParallelRequests(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
              </div>
            </section>
          ) : null}

          {/* Per-Scope Model Allowlist (Strict Intersection: Org ∩ BU ∩ Team ∩ User) */}
          <section
            className="space-y-3 border-t border-line pt-5"
            data-testid="policy-model-allowlist"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <ShieldCheck className="size-3.5 text-plot" strokeWidth={1.75} />
                <h3 className="text-xs font-semibold tracking-[0.05em] text-muted uppercase">
                  Allowed Models (Compliance Allowlist)
                </h3>
              </div>
              <div className="inline-flex rounded-lg border border-line bg-well p-0.5 text-[11px]">
                <button
                  type="button"
                  id="policy-allowlist-inherit"
                  aria-pressed={!restrictModels}
                  onClick={() => setRestrictModels(false)}
                  className={`rounded-md px-2.5 py-0.5 font-medium transition-colors ${
                    !restrictModels
                      ? 'bg-card text-ink shadow-xs'
                      : 'text-muted hover:text-ink'
                  }`}
                >
                  Inherit All
                </button>
                <button
                  type="button"
                  id="policy-allowlist-restrict"
                  aria-pressed={restrictModels}
                  onClick={() => {
                    setRestrictModels(true);
                    if (allowedModelIds.length === 0) {
                      setAllowedModelIds(
                        ancestorPermittedModelIds.length > 0
                          ? ancestorPermittedModelIds
                          : enabledCatalogModels.map((m) => m.modelId),
                      );
                    }
                  }}
                  className={`rounded-md px-2.5 py-0.5 font-medium transition-colors ${
                    restrictModels
                      ? 'bg-card text-ink shadow-xs'
                      : 'text-muted hover:text-ink'
                  }`}
                >
                  Restrict
                </button>
              </div>
            </div>

            {!restrictModels ? (
              <p className="text-[11.5px] text-muted">
                Inherits all org-enabled models permitted by parent scopes (Org → BU → Team → User).
                Switch to <strong className="text-ink">Restrict</strong> to confine this scope to
                specific 1P or 3P models.
              </p>
            ) : (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] text-muted">
                    Strict intersection enforced at Gateway (HTTP 403 outside intersection) and MDM
                    profiles.
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setAllowedModelIds(
                          enabledCatalogModels
                            .filter((m) => m.provider === 'google')
                            .map((m) => m.modelId),
                        )
                      }
                      className="rounded-md border border-line bg-card px-2 py-0.5 text-[10.5px] font-medium text-mid transition-colors hover:border-plot hover:text-plot"
                    >
                      1P Gemini 4 Only
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setAllowedModelIds(
                          enabledCatalogModels
                            .filter((m) => m.tier === 'flash' || m.tier === 'flash_lite')
                            .map((m) => m.modelId),
                        )
                      }
                      className="rounded-md border border-line bg-card px-2 py-0.5 text-[10.5px] font-medium text-mid transition-colors hover:border-plot hover:text-plot"
                    >
                      Economy Floor Only
                    </button>
                    <button
                      type="button"
                      onClick={() => setAllowedModelIds(enabledCatalogModels.map((m) => m.modelId))}
                      className="rounded-md border border-line bg-card px-2 py-0.5 text-[10.5px] font-medium text-muted transition-colors hover:text-ink"
                    >
                      Select All
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-1.5 rounded-xl border border-line bg-card p-2.5 sm:grid-cols-2">
                  {enabledCatalogModels.map((m) => {
                    const checked = allowedModelIds.includes(m.modelId);
                    const blockedByAncestors = ancestorBlockedByMap.get(m.modelId);
                    return (
                      <label
                        key={m.modelId}
                        title={
                          blockedByAncestors
                            ? `Restricted by parent scope: ${blockedByAncestors.join(', ')}`
                            : undefined
                        }
                        className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-surface-hover ${
                          blockedByAncestors ? 'opacity-70' : ''
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleAllowedModel(m.modelId)}
                          className="rounded border-line accent-plot"
                        />
                        <span className="min-w-0 flex-1 truncate font-mono-tabular text-[11.5px] font-medium text-ink">
                          {m.modelId}
                        </span>
                        {blockedByAncestors ? (
                          <span className="shrink-0 rounded border border-status-alert-border bg-status-alert-bg/60 px-1.5 py-0.5 text-[9.5px] font-medium text-status-alert">
                            Parent blocked
                          </span>
                        ) : (
                          <span className="text-[10px] text-muted uppercase">{m.provider}</span>
                        )}
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Effective Allowed Models Intersection Summary (Org ∩ BU ∩ Team ∩ User) */}
            <div
              data-testid="policy-effective-models-summary"
              className={`space-y-2 rounded-xl border p-3.5 ${
                enabledCatalogModels.length > 0 && effectiveAllowedModelIds.length === 0
                  ? 'border-status-blocked-border bg-status-blocked-bg/40'
                  : activeAncestorConstraints.length > 0 || restrictModels
                    ? 'border-accent-border bg-accent-subtle/35'
                    : 'border-line bg-paper/60'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11.5px] font-semibold text-ink">
                  Effective Allowed Models (Org ∩ BU ∩ Team ∩ User)
                </span>
                <span
                  className={`rounded-full border px-2 py-0.5 font-mono-tabular text-[10.5px] font-semibold ${
                    enabledCatalogModels.length > 0 && effectiveAllowedModelIds.length === 0
                      ? 'border-status-blocked-border bg-status-blocked-bg text-status-blocked'
                      : 'border-line bg-card text-mid'
                  }`}
                >
                  {effectiveAllowedModelIds.length} of {enabledCatalogModels.length} enabled
                </span>
              </div>

              {activeAncestorConstraints.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-mid">
                  <span className="font-medium text-muted">Parent constraints:</span>
                  {activeAncestorConstraints.map((ancestor) => (
                    <span
                      key={ancestor.scopeLabel}
                      title={ancestor.allowedModels.join(', ')}
                      className="inline-flex items-center gap-1 rounded-md border border-status-alert-border bg-status-alert-bg/50 px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-medium text-status-alert"
                    >
                      {ancestor.scopeLabel} ({ancestor.allowedModels.length})
                    </span>
                  ))}
                </div>
              ) : null}

              {enabledCatalogModels.length === 0 ? (
                <p className="text-[11px] text-muted">
                  No catalog models are currently enabled org-wide.
                </p>
              ) : effectiveAllowedModelIds.length === 0 ? (
                <p className="text-[11.5px] leading-relaxed text-status-blocked">
                  Zero models remain in the intersection of parent and local allowlists. Requests at
                  this scope will fail closed with HTTP 403 until at least one model overlaps.
                </p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {effectiveAllowedModelIds.map((modelId) => (
                    <span
                      key={modelId}
                      className="inline-flex items-center rounded-full border border-line bg-card px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-ink"
                    >
                      {modelId}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* Collapsible MCP, Tool & Per-Request Guardrails */}
          <section
            className="space-y-3 border-t border-line pt-5"
            data-testid="policy-mcp-tool-guardrails"
          >
            <button
              type="button"
              id="policy-mcp-guardrails-toggle"
              data-testid="policy-mcp-guardrails-toggle"
              aria-expanded={showMcpGuardrails}
              onClick={() => setShowMcpGuardrails((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 text-left"
            >
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <Wrench className="size-3.5 text-plot" strokeWidth={1.75} />
                  <h3 className="text-xs font-semibold tracking-[0.05em] text-muted uppercase">
                    MCP, Tool &amp; Per-Request Guardrails
                  </h3>
                  {(() => {
                    const activeCount =
                      (allowedMcpServers.length > 0 ? 1 : 0) +
                      (blockedMcpServers.length > 0 ? 1 : 0) +
                      (blockedTools.length > 0 ? 1 : 0) +
                      (maxToolSchemaEstTokens.trim() !== '' ? 1 : 0) +
                      (maxInputTokensPerRequest.trim() !== '' ? 1 : 0) +
                      (maxCostUsdPerRequest.trim() !== '' ? 1 : 0);
                    return activeCount > 0 ? (
                      <span className="rounded-full border border-blue-2 bg-blue-1 px-2 py-0.5 font-mono-tabular text-[10px] font-semibold text-blue-5">
                        {activeCount} active
                      </span>
                    ) : null;
                  })()}
                </div>
                <p className="mt-0.5 text-xs text-muted">
                  Restrict MCP servers, block high-risk tools, and enforce per-request token or USD
                  ceilings at the Gateway.
                </p>
              </div>
              {showMcpGuardrails ? (
                <ChevronDown className="size-4 shrink-0 text-muted" />
              ) : (
                <ChevronRight className="size-4 shrink-0 text-muted" />
              )}
            </button>

            {showMcpGuardrails ? (
              <div className="space-y-4 rounded-xl border border-line bg-paper/60 p-4">
                <ChipListInput
                  id="policy-allowed-mcp-servers"
                  label="Allowed MCP Servers (Optional Allowlist)"
                  placeholder="e.g. github, jira, bigquery"
                  hint="Leave empty to inherit all MCP servers permitted by parent scopes."
                  items={allowedMcpServers}
                  draft={allowedMcpDraft}
                  onDraftChange={setAllowedMcpDraft}
                  onItemsChange={setAllowedMcpServers}
                />

                <ChipListInput
                  id="policy-blocked-mcp-servers"
                  label="Blocked MCP Servers"
                  placeholder="e.g. filesystem-unrestricted, shell-exec"
                  hint="Explicitly denied MCP servers (comma-separated); takes precedence over allowlists."
                  items={blockedMcpServers}
                  draft={blockedMcpDraft}
                  onDraftChange={setBlockedMcpDraft}
                  onItemsChange={setBlockedMcpServers}
                  tone="blocked"
                />

                <ChipListInput
                  id="policy-blocked-tools"
                  label="Blocked Tool Names"
                  placeholder="e.g. run_command, delete_database"
                  hint="Individual tool identifiers blocked at the Gateway with HTTP 403."
                  items={blockedTools}
                  draft={blockedToolsDraft}
                  onDraftChange={setBlockedToolsDraft}
                  onItemsChange={setBlockedTools}
                  tone="blocked"
                />

                <div className="grid grid-cols-1 items-start gap-3 border-t border-line pt-3.5 sm:grid-cols-3">
                  <div>
                    <label
                      htmlFor="policy-max-tool-schema-tokens"
                      className="ledger-label"
                      title="Max Tool Schema Tokens"
                    >
                      Max Tool Schema
                    </label>
                    <input
                      id="policy-max-tool-schema-tokens"
                      data-testid="policy-max-tool-schema-tokens"
                      type="number"
                      min="0"
                      max="10000000"
                      step="500"
                      placeholder="Unlimited"
                      value={maxToolSchemaEstTokens}
                      onChange={(e) => setMaxToolSchemaEstTokens(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                    <p className="ledger-hint">Caps bloated MCP tool schema tokens.</p>
                  </div>

                  <div>
                    <label
                      htmlFor="policy-max-input-tokens"
                      className="ledger-label"
                      title="Max Input Tokens / Request"
                    >
                      Max Input / Req
                    </label>
                    <input
                      id="policy-max-input-tokens"
                      data-testid="policy-max-input-tokens"
                      type="number"
                      min="0"
                      max="10000000"
                      step="1000"
                      placeholder="Unlimited"
                      value={maxInputTokensPerRequest}
                      onChange={(e) => setMaxInputTokensPerRequest(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                    <p className="ledger-hint">Rejects oversized single prompts (tokens).</p>
                  </div>

                  <div>
                    <label
                      htmlFor="policy-max-cost-usd"
                      className="ledger-label"
                      title="Max Cost / Request (USD)"
                    >
                      Max Cost / Req ($)
                    </label>
                    <input
                      id="policy-max-cost-usd"
                      data-testid="policy-max-cost-usd"
                      type="number"
                      min="0"
                      max="100000"
                      step="0.05"
                      placeholder="Unlimited"
                      value={maxCostUsdPerRequest}
                      onChange={(e) => setMaxCostUsdPerRequest(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                    <p className="ledger-hint">Circuit breaker per inference call (USD).</p>
                  </div>
                </div>
              </div>
            ) : null}
          </section>

          {/* Enforcement Mode (Enforce vs Shadow Dry-Run) */}
          <section
            className="space-y-3 border-t border-line pt-5"
            data-testid="policy-enforcement-mode"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <ShieldCheck className="size-3.5 text-plot" strokeWidth={1.75} />
                <h3 className="text-xs font-semibold tracking-[0.05em] text-muted uppercase">
                  Enforcement Mode
                </h3>
              </div>
              <div
                role="radiogroup"
                aria-label="Budget enforcement mode"
                className="inline-flex rounded-lg border border-line bg-well p-0.5 text-[11px]"
              >
                <button
                  type="button"
                  id="policy-mode-enforce"
                  data-testid="policy-mode-enforce"
                  role="radio"
                  aria-checked={enforcementMode === 'enforce'}
                  onClick={() => setEnforcementMode('enforce')}
                  className={`rounded-md px-2.5 py-0.5 font-medium transition-colors ${
                    enforcementMode === 'enforce'
                      ? 'bg-card text-ink shadow-xs'
                      : 'text-muted hover:text-ink'
                  }`}
                >
                  Enforce
                </button>
                <button
                  type="button"
                  id="policy-mode-shadow"
                  data-testid="policy-mode-shadow"
                  role="radio"
                  aria-checked={enforcementMode === 'shadow'}
                  onClick={() => setEnforcementMode('shadow')}
                  className={`rounded-md px-2.5 py-0.5 font-medium transition-colors ${
                    enforcementMode === 'shadow'
                      ? 'bg-card text-status-alert shadow-xs'
                      : 'text-muted hover:text-ink'
                  }`}
                >
                  Shadow (Dry-Run)
                </button>
              </div>
            </div>
            <p
              className={`rounded-xl border px-3.5 py-2.5 text-[11.5px] leading-relaxed ${
                enforcementMode === 'shadow'
                  ? 'border-status-alert-border bg-status-alert-bg/45 text-mid'
                  : 'border-line bg-paper/60 text-muted'
              }`}
            >
              {enforcementMode === 'shadow' ? (
                <>
                  <strong className="font-semibold text-ink">Shadow Mode (Dry-Run):</strong>{' '}
                  Evaluates thresholds and logs{' '}
                  <code className="font-mono-tabular text-ink">SHADOW_DOWNGRADE</code> /{' '}
                  <code className="font-mono-tabular text-ink">SHADOW_BLOCK</code> telemetry without
                  rewriting models or interrupting developers.
                </>
              ) : (
                <>
                  <strong className="font-semibold text-ink">Enforce Mode:</strong> Gateway
                  actively rewrites Frontier/Pro requests at the downgrade threshold and returns
                  HTTP 429 at the hard-stop limit. Switch to{' '}
                  <strong className="text-ink">Shadow (Dry-Run)</strong> to log{' '}
                  <code className="font-mono-tabular text-mid">SHADOW_BLOCK</code> /{' '}
                  <code className="font-mono-tabular text-mid">SHADOW_DOWNGRADE</code> without
                  interrupting developers.
                </>
              )}
            </p>
          </section>

          {/* Threshold Enforcement Tiers */}
          <section className="space-y-3 border-t border-line pt-5">
            <h3 className="text-xs font-semibold tracking-[0.05em] text-muted uppercase">
              Graduated Enforcement Thresholds (%)
            </h3>
            <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="policy-alert1" className="ledger-label">
                  Alert 1 (%)
                </label>
                <input
                  id="policy-alert1"
                  type="number"
                  min="1"
                  max="100"
                  value={alertPct1}
                  onChange={(e) => setAlertPct1(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">First threshold alert notification.</p>
              </div>
              <div>
                <label htmlFor="policy-alert2" className="ledger-label">
                  Alert 2 (%)
                </label>
                <input
                  id="policy-alert2"
                  type="number"
                  min="1"
                  max="100"
                  value={alertPct2}
                  onChange={(e) => setAlertPct2(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Escalation warning prior to downgrade.</p>
              </div>
              <div>
                <label
                  htmlFor="policy-downgrade"
                  className="ledger-label text-status-downgraded"
                >
                  Auto-Downgrade (%)
                </label>
                <input
                  id="policy-downgrade"
                  type="number"
                  min="1"
                  max="100"
                  value={downgradePct}
                  onChange={(e) => setDowngradePct(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Routes Pro/Frontier models to economy floor.</p>
              </div>
              <div>
                <label htmlFor="policy-hardstop" className="ledger-label text-status-blocked">
                  Hard Stop (%)
                </label>
                <input
                  id="policy-hardstop"
                  type="number"
                  min="1"
                  max="100"
                  value={hardStopPct}
                  onChange={(e) => setHardStopPct(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Fail-closed HTTP 429 until topped up.</p>
              </div>
            </div>
          </section>

          {/* Collapsible 90% Auto-Downgrade Model Rewrite Map */}
          <section className="space-y-3 border-t border-line pt-5">
            <button
              type="button"
              aria-expanded={showAdvancedMap}
              onClick={() => setShowAdvancedMap((prev) => !prev)}
              className="flex w-full items-center justify-between text-left"
            >
              <div>
                <h3 className="text-xs font-semibold tracking-[0.05em] text-muted uppercase">
                  {downgradePct || 90}% Auto-Downgrade Routing Map ({frontierModels.length} models)
                </h3>
                <p className="mt-0.5 text-xs text-muted">
                  Defaults to routing Frontier/Pro models to{' '}
                  <code className="font-mono-tabular text-mid">gemini-4-hydrogen</code>. Click to
                  customize.
                </p>
              </div>
              {showAdvancedMap ? (
                <ChevronDown className="size-4 text-muted" />
              ) : (
                <ChevronRight className="size-4 text-muted" />
              )}
            </button>
            {showAdvancedMap ? (
              <div className="divide-y divide-line rounded-xl border border-line bg-card">
                {frontierModels.map((sourceModel) => (
                  <div
                    key={sourceModel}
                    className="flex items-center justify-between gap-3 px-3 py-2.5"
                  >
                    <span className="truncate font-mono-tabular text-xs font-medium text-ink">
                      {sourceModel}
                    </span>
                    <div className="flex items-center gap-2">
                      <ArrowRight className="size-3.5 shrink-0 text-muted" />
                      <select
                        aria-label={`Downgrade target for ${sourceModel}`}
                        value={downgradeMap[sourceModel] ?? 'gemini-4-hydrogen'}
                        onChange={(e) =>
                          setDowngradeMap((prev) => ({
                            ...prev,
                            [sourceModel]: e.target.value,
                          }))
                        }
                        className="ledger-input w-44 py-1 font-mono-tabular text-xs"
                      >
                        {fallbackOptions.map((fb) => (
                          <option key={fb} value={fb}>
                            {fb}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
          </section>

          {/* Org-Wide Billing Reset Timezone (Read-Only Alignment) */}
          <section className="rounded-xl border border-line bg-paper/60 px-4 py-3 text-xs text-mid">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-ink">Billing Cycle Reset</span>
              <code className="rounded border border-line bg-card px-2 py-0.5 font-mono-tabular text-[11.5px] text-ink">
                00:00 {orgTimezone}
              </code>
            </div>
            <p className="mt-1 text-[11px] text-muted">
              Daily and monthly budget counters reset consistently across the organization in{' '}
              <code className="font-mono-tabular text-mid">{orgTimezone}</code>. Change org-wide
              under <strong className="text-ink">Gateway → Guardrails &amp; Settings</strong>.
            </p>
          </section>
        </form>
      ) : null}
    </SlideOverDrawer>
  );
}
