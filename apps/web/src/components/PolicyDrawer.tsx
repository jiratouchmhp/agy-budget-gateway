import { useEffect, useMemo, useState } from 'react';
import type {
  BudgetEnforcementMode,
  BudgetPolicy,
  BudgetStatus,
  ModelCatalogEntry,
  ScopeType,
} from '@agy/shared';
import { DEFAULT_DOWNGRADE_MAP } from '@agy/shared';
import { ArrowRight, X } from 'lucide-react';
import { upsertBudgetPolicy } from '../api/client';
import {
  formatDisplayCurrency,
  formatProviderLabel,
  formatScopeLabel,
  formatSpendPrecise,
} from '../utils/format';
import { BudgetBar } from './BudgetBar';
import { SlideOverDrawer } from './SlideOverDrawer';
import { useToast } from './ToastProvider';
import { FactList } from './ui/Page';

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

function fallbackModelDisplayName(modelId: string): string {
  return modelId
    .replace(/^vertex_ai\//i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b([a-z])/g, (m) => m.toUpperCase());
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
                    ? 'inline-flex items-center gap-1 rounded-full border border-status-blocked-border bg-status-blocked-bg px-2.5 py-0.5 text-caption font-medium text-status-blocked'
                    : 'inline-flex items-center gap-1 rounded-full border border-line bg-well px-2.5 py-0.5 text-caption font-medium text-ink'
                }
              >
                <span className="max-w-[200px] truncate" title={chip}>
                  {chip}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${chip}`}
                  onClick={() => onItemsChange(items.filter((x) => x !== chip))}
                  className="rounded-full p-0.5 transition-colors hover:bg-black/10 dark:hover:bg-white/10"
                >
                  <X className="size-3" strokeWidth={2} aria-hidden="true" />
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
          className="w-full bg-transparent px-1 py-0.5 text-small text-ink placeholder:text-muted focus:outline-none"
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
              ? 'Paused at $0'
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

  const projectedStatusLabel = monthlyUncapped
    ? 'No cap'
    : projectedStatus === 'blocked'
      ? 'Will stop new requests right away'
      : projectedStatus === 'downgraded'
        ? 'Will move to a cheaper model right away'
        : projectedStatus === 'alert'
          ? 'Near the cap'
          : 'Within cap';

  const summaryFacts = target
    ? [
        {
          label: formatScopeLabel(target.scopeType),
          value: target.scopeName,
        },
        {
          label: 'Used this month',
          value: (
            <>
              {formatSpendPrecise(target.monthlySpendUsd)}
              {target.activeTopupUsd > 0 ? (
                <span className="ml-2 text-caption font-medium text-positive">
                  (+{formatDisplayCurrency(target.activeTopupUsd, { decimals: 0 })} extra)
                </span>
              ) : null}
            </>
          ),
        },
        {
          label: 'Projected cap',
          value: monthlyUncapped
            ? 'No cap'
            : previewEffectiveLimit === 0
              ? '$0 (stops requests)'
              : `${formatDisplayCurrency(previewEffectiveLimit, { decimals: 0 })} (${previewPct.toFixed(0)}% used)`,
        },
      ]
    : [];

  return (
    <SlideOverDrawer
      open={target !== null}
      onClose={onClose}
      title={target ? `Edit cap — ${target.scopeName}` : 'Edit cap'}
      subtitle="Changes apply to new requests right away."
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
            {saving ? 'Saving…' : 'Save cap'}
          </button>
        </>
      }
    >
      {target ? (
        <form id="policy-editor-form" onSubmit={handleSubmit} className="space-y-6">
          <div className="space-y-3">
            <FactList items={summaryFacts} className="border-y border-line" />
            {!monthlyUncapped ? (
              <div className="space-y-1.5">
                <BudgetBar
                  utilizationPct={previewPct}
                  status={projectedStatus}
                  alertPct1={Number(alertPct1) || 70}
                  alertPct2={Number(alertPct2) || 85}
                  downgradePct={Number(downgradePct) || 90}
                  hardStopPct={Number(hardStopPct) || 100}
                  showTicks
                  showTickLabels
                  ariaLabel={`Projected spend is ${Math.round(previewPct)}% of cap`}
                />
                {projectedStatus !== 'healthy' ? (
                  <p
                    className={`pt-2 text-small font-medium ${
                      projectedStatus === 'blocked'
                        ? 'text-status-blocked'
                        : projectedStatus === 'downgraded'
                          ? 'text-status-downgraded'
                          : 'text-status-alert'
                    }`}
                  >
                    {projectedStatusLabel}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>

          {formError ? (
            <div
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
            >
              {formError}
            </div>
          ) : null}

          {/* Primary spend caps */}
          <section className="space-y-4 border-t border-line pt-5">
            <h3 className="text-body font-semibold text-ink">Monthly cap</h3>

            <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label
                    htmlFor="policy-monthly-limit"
                    className="text-caption font-medium text-mid"
                  >
                    Monthly cap (USD)
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-caption font-medium text-mid">
                    <input
                      id="policy-monthly-uncapped"
                      type="checkbox"
                      checked={monthlyUncapped}
                      onChange={(e) => setMonthlyUncapped(e.target.checked)}
                      className="rounded border-line accent-plot"
                    />
                    No cap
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
                  placeholder={monthlyUncapped ? 'No cap at this level' : '0.00'}
                  onChange={(e) => setMonthlyUsdLimit(e.target.value)}
                  className="ledger-input font-mono-tabular disabled:bg-well disabled:text-muted"
                />
                <p className="ledger-hint">
                  {monthlyUncapped
                    ? 'No limit at this level. Parent and child caps still apply.'
                    : 'Set $0 to stop new requests right away.'}
                </p>
                {exceedsParent ? (
                  <p className="mt-1.5 text-small text-status-alert">
                    Above the parent cap of{' '}
                    {formatDisplayCurrency(target.parentLimitUsd ?? 0, { decimals: 0 })}. Requests
                    still stop at the parent cap.
                  </p>
                ) : null}
              </div>

              {target.scopeType === 'user' ? (
                <div>
                  <label htmlFor="policy-daily-limit" className="ledger-label">
                    Daily cap (USD)
                  </label>
                  <input
                    id="policy-daily-limit"
                    data-testid="policy-daily-limit"
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder="No daily cap"
                    value={dailyUsdLimit}
                    onChange={(e) => setDailyUsdLimit(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">Stops runaway loops overnight.</p>
                </div>
              ) : (
                <p className="pt-5 text-small text-mid">
                  {target.scopeType === 'org'
                    ? 'The organization cap applies across every business unit.'
                    : target.scopeType === 'bu'
                      ? 'The business unit cap covers every team inside this unit.'
                      : 'The team cap pools spend across everyone in this team. Daily caps are set per person.'}
                </p>
              )}
            </div>
          </section>

          {/* Thresholds */}
          <section className="space-y-3 border-t border-line pt-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-body font-semibold text-ink">When to warn or stop</h3>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setAlertPct1('70');
                    setAlertPct2('85');
                    setDowngradePct('90');
                    setHardStopPct('100');
                  }}
                  className="rounded-md border border-line bg-card px-2 py-1 text-caption font-medium text-mid hover:border-line-strong hover:text-ink"
                >
                  Standard
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAlertPct1('60');
                    setAlertPct2('75');
                    setDowngradePct('80');
                    setHardStopPct('100');
                  }}
                  className="rounded-md border border-line bg-card px-2 py-1 text-caption font-medium text-mid hover:border-line-strong hover:text-ink"
                >
                  Cheaper earlier
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAlertPct1('80');
                    setAlertPct2('95');
                    setDowngradePct('100');
                    setHardStopPct('100');
                  }}
                  className="rounded-md border border-line bg-card px-2 py-1 text-caption font-medium text-mid hover:border-line-strong hover:text-ink"
                >
                  Alert then stop
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="policy-alert1" className="ledger-label">
                  First alert (%)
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
              </div>
              <div>
                <label htmlFor="policy-alert2" className="ledger-label">
                  Second alert (%)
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
              </div>
              <div>
                <label htmlFor="policy-downgrade" className="ledger-label text-status-downgraded">
                  Cheaper model (%)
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
              </div>
              <div>
                <label htmlFor="policy-hardstop" className="ledger-label text-status-blocked">
                  Stop requests (%)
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
              </div>
            </div>

            <div
              className="flex flex-wrap items-center justify-between gap-2 pt-1"
              data-testid="policy-enforcement-mode"
            >
              <span className="text-small font-medium text-ink">Action at limit</span>
              <div
                role="radiogroup"
                aria-label="Action at limit"
                className="inline-flex rounded-lg border border-line bg-well p-0.5 text-caption"
              >
                <button
                  type="button"
                  id="policy-mode-enforce"
                  data-testid="policy-mode-enforce"
                  role="radio"
                  aria-checked={enforcementMode === 'enforce'}
                  onClick={() => setEnforcementMode('enforce')}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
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
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                    enforcementMode === 'shadow'
                      ? 'bg-card text-status-alert shadow-xs'
                      : 'text-muted hover:text-ink'
                  }`}
                >
                  Log only
                </button>
              </div>
            </div>
            <p className="text-small text-mid">
              {enforcementMode === 'shadow'
                ? 'Log only records when a cap would trigger without switching models or stopping work.'
                : 'Enforce switches requests to a cheaper model and stops new requests at the cap.'}
            </p>
          </section>

          {/* Allowed models */}
          <section
            className="space-y-3 border-t border-line pt-5"
            data-testid="policy-model-allowlist"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-body font-semibold text-ink">Allowed models</h3>
              <div className="inline-flex rounded-lg border border-line bg-well p-0.5 text-caption">
                <button
                  type="button"
                  id="policy-allowlist-inherit"
                  aria-pressed={!restrictModels}
                  onClick={() => setRestrictModels(false)}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                    !restrictModels ? 'bg-card text-ink shadow-xs' : 'text-muted hover:text-ink'
                  }`}
                >
                  Use parent’s list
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
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                    restrictModels ? 'bg-card text-ink shadow-xs' : 'text-muted hover:text-ink'
                  }`}
                >
                  Choose models
                </button>
              </div>
            </div>

            {!restrictModels ? (
              <p className="text-small text-mid">
                Uses every model enabled for the organization and parent levels.
              </p>
            ) : (
              <div className="space-y-2.5">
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
                    className="rounded-md border border-line bg-card px-2 py-1 text-caption font-medium text-mid hover:border-line-strong hover:text-ink"
                  >
                    Google only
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
                    className="rounded-md border border-line bg-card px-2 py-1 text-caption font-medium text-mid hover:border-line-strong hover:text-ink"
                  >
                    Cheaper models only
                  </button>
                  <button
                    type="button"
                    onClick={() => setAllowedModelIds(enabledCatalogModels.map((m) => m.modelId))}
                    className="rounded-md border border-line bg-card px-2 py-1 text-caption font-medium text-muted hover:text-ink"
                  >
                    Select all
                  </button>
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
                            ? `Restricted above by ${blockedByAncestors.join(', ')}`
                            : undefined
                        }
                        className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-small transition-colors hover:bg-surface-hover"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleAllowedModel(m.modelId)}
                          className="rounded border-line accent-plot"
                        />
                        <span className="min-w-0 flex-1 text-small font-medium text-ink">
                          {m.displayName}
                        </span>
                        {blockedByAncestors ? (
                          <span className="shrink-0 text-caption font-medium text-status-alert">
                            Blocked above
                          </span>
                        ) : (
                          <span className="shrink-0 text-caption text-muted">
                            {formatProviderLabel(m.provider)}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            <div
              data-testid="policy-effective-models-summary"
              className="space-y-1.5 text-small text-mid"
            >
              <p className="text-caption font-medium text-muted">
                Effective models: {effectiveAllowedModelIds.length} of {enabledCatalogModels.length}{' '}
                enabled
              </p>
              {activeAncestorConstraints.length > 0 ? (
                <p className="text-caption text-status-alert">
                  Limited by parent rules:{' '}
                  {activeAncestorConstraints
                    .map((a) => `${a.scopeLabel} (${a.allowedModels.length})`)
                    .join(', ')}
                </p>
              ) : null}
              {enabledCatalogModels.length > 0 && effectiveAllowedModelIds.length === 0 ? (
                <p className="text-small font-medium text-status-blocked">
                  No models overlap with the parent list. All requests will be stopped until at
                  least one model is shared.
                </p>
              ) : null}
            </div>
          </section>

          {/* Collapsed More limits: rate limits, tool guardrails, single-request caps, and cheaper model routing */}
          <details className="border-t border-line pt-4">
            <summary className="cursor-pointer select-none text-body font-semibold text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 rounded">
              More limits
              {moreLimitsCount > 0 ? (
                <span className="ml-2 font-mono-tabular text-small font-normal text-muted">
                  ({moreLimitsCount} set)
                </span>
              ) : null}
            </summary>

            <div className="mt-4 space-y-6">
              {target.scopeType === 'team' || target.scopeType === 'user' ? (
                <section className="space-y-3" data-testid="policy-litellm-velocity">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-small font-semibold text-ink">Rate limits</h4>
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
                        className="rounded-md border border-line bg-card px-2 py-1 text-caption font-medium text-mid hover:border-line-strong hover:text-ink"
                      >
                        {target.scopeType === 'team' ? 'Team default' : 'Individual default'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setTpmLimit('');
                          setRpmLimit('');
                          setMaxParallelRequests('');
                        }}
                        className="rounded-md border border-line bg-card px-2 py-1 text-caption font-medium text-muted hover:text-ink"
                      >
                        No limit
                      </button>
                    </div>
                  </div>
                  <p className="text-small text-muted">
                    Leave blank for no rate limit on bursts.
                  </p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div>
                      <label htmlFor="policy-tpm-limit" className="ledger-label">
                        Tokens / min
                      </label>
                      <input
                        id="policy-tpm-limit"
                        data-testid="policy-tpm-limit"
                        type="number"
                        min="1000"
                        step="1"
                        placeholder="No limit"
                        value={tpmLimit}
                        onChange={(e) => setTpmLimit(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                    </div>
                    <div>
                      <label htmlFor="policy-rpm-limit" className="ledger-label">
                        Requests / min
                      </label>
                      <input
                        id="policy-rpm-limit"
                        data-testid="policy-rpm-limit"
                        type="number"
                        min="1"
                        step="1"
                        placeholder="No limit"
                        value={rpmLimit}
                        onChange={(e) => setRpmLimit(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                    </div>
                    <div>
                      <label htmlFor="policy-parallel-limit" className="ledger-label">
                        Concurrent requests
                      </label>
                      <input
                        id="policy-parallel-limit"
                        data-testid="policy-parallel-limit"
                        type="number"
                        min="1"
                        step="1"
                        placeholder="No limit"
                        value={maxParallelRequests}
                        onChange={(e) => setMaxParallelRequests(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                    </div>
                  </div>
                </section>
              ) : null}

              <section
                className="space-y-4 border-t border-line pt-4"
                data-testid="policy-mcp-tool-guardrails"
              >
                <div>
                  <h4 className="text-small font-semibold text-ink">
                    Tools and single-request limits
                  </h4>
                  <p className="mt-0.5 text-small text-muted">
                    Restrict MCP servers, block specific tools, or cap the size and cost of one
                    request.
                  </p>
                </div>

                <ChipListInput
                  id="policy-allowed-mcp-servers"
                  label="Allowed MCP servers (optional)"
                  placeholder="e.g. github, jira, bigquery"
                  hint="Leave blank to allow all servers permitted by parent levels."
                  items={allowedMcpServers}
                  draft={allowedMcpDraft}
                  onDraftChange={setAllowedMcpDraft}
                  onItemsChange={setAllowedMcpServers}
                />

                <ChipListInput
                  id="policy-blocked-mcp-servers"
                  label="Blocked MCP servers"
                  placeholder="e.g. shell-exec"
                  hint="Blocked servers always override allowlists."
                  items={blockedMcpServers}
                  draft={blockedMcpDraft}
                  onDraftChange={setBlockedMcpDraft}
                  onItemsChange={setBlockedMcpServers}
                  tone="blocked"
                />

                <ChipListInput
                  id="policy-blocked-tools"
                  label="Blocked tool names"
                  placeholder="e.g. run_command, delete_database"
                  hint="Requests calling these tools are rejected."
                  items={blockedTools}
                  draft={blockedToolsDraft}
                  onDraftChange={setBlockedToolsDraft}
                  onItemsChange={setBlockedTools}
                  tone="blocked"
                />

                <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-3">
                  <div>
                    <label htmlFor="policy-max-tool-schema-tokens" className="ledger-label">
                      Max tool schema tokens
                    </label>
                    <input
                      id="policy-max-tool-schema-tokens"
                      data-testid="policy-max-tool-schema-tokens"
                      type="number"
                      min="0"
                      max="10000000"
                      step="500"
                      placeholder="No limit"
                      value={maxToolSchemaEstTokens}
                      onChange={(e) => setMaxToolSchemaEstTokens(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                  </div>

                  <div>
                    <label htmlFor="policy-max-input-tokens" className="ledger-label">
                      Max input tokens / req
                    </label>
                    <input
                      id="policy-max-input-tokens"
                      data-testid="policy-max-input-tokens"
                      type="number"
                      min="0"
                      max="10000000"
                      step="1000"
                      placeholder="No limit"
                      value={maxInputTokensPerRequest}
                      onChange={(e) => setMaxInputTokensPerRequest(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                  </div>

                  <div>
                    <label htmlFor="policy-max-cost-usd" className="ledger-label">
                      Max cost / req (USD)
                    </label>
                    <input
                      id="policy-max-cost-usd"
                      data-testid="policy-max-cost-usd"
                      type="number"
                      min="0"
                      max="100000"
                      step="0.05"
                      placeholder="No limit"
                      value={maxCostUsdPerRequest}
                      onChange={(e) => setMaxCostUsdPerRequest(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                  </div>
                </div>
              </section>

              <section className="space-y-3 border-t border-line pt-4">
                <div>
                  <h4 className="text-small font-semibold text-ink">
                    Cheaper model routing at {downgradePct || 90}%
                  </h4>
                  <p className="mt-0.5 text-small text-muted">
                    Choose which model handles requests once spend reaches {downgradePct || 90}%.
                  </p>
                </div>
                <div className="divide-y divide-line rounded-xl border border-line bg-card">
                  {frontierModels.map((sourceModel) => (
                    <div
                      key={sourceModel}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
                    >
                      <span className="text-small font-medium text-ink">
                        {modelLabel(sourceModel)}
                      </span>
                      <div className="flex items-center gap-2">
                        <ArrowRight
                          className="size-3.5 shrink-0 text-muted"
                          aria-hidden="true"
                        />
                        <select
                          aria-label={`Cheaper model for ${modelLabel(sourceModel)}`}
                          value={downgradeMap[sourceModel] ?? 'gemini-4-hydrogen'}
                          onChange={(e) =>
                            setDowngradeMap((prev) => ({
                              ...prev,
                              [sourceModel]: e.target.value,
                            }))
                          }
                          className="ledger-input w-48 py-1 text-small"
                        >
                          {fallbackOptions.map((fb) => (
                            <option key={fb} value={fb}>
                              {modelLabel(fb)}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            </div>
          </details>

          <p className="border-t border-line pt-3 text-small text-muted">
            Monthly and daily totals reset at 00:00 {orgTimezone}. Change the reset time in
            Settings.
          </p>
        </form>
      ) : null}
    </SlideOverDrawer>
  );
}
