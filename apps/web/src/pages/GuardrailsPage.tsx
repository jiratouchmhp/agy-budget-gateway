import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BudgetEnforcementMode,
  ModelArmorMode,
  ModelCatalogEntry,
  OpsSettings,
} from '@agy/shared';
import {
  ApiError,
  getModels,
  getOpsSettings,
  updateOpsSettings,
  upsertBudgetPolicy,
} from '../api/client';
import {
  ReadOnlyNotice,
  ReadOnlySettingRows,
  SettingsSection,
  ToggleSwitch,
  useUnsavedChangesGuard,
} from '../components/settings/SettingsShared';
import { useToast } from '../components/ToastProvider';
import { Dialog } from '../components/ui/Dialog';
import { LoadError, PageHeader, Skeleton, linkClass } from '../components/ui/Page';
import { Link } from '../router';
import { useSession } from '../session';
import { cn } from '../utils/cn';
import { formatDisplayCurrency } from '../utils/format';

interface PendingConfirm {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
}

const ARMOR_MODES: Array<{ id: ModelArmorMode; label: string; effect: string }> = [
  {
    id: 'enforce_mask',
    label: 'Enforce and mask',
    effect: 'Blocks prompt injection attacks and masks sensitive data before requests leave Google Cloud.',
  },
  {
    id: 'observe_only',
    label: 'Observe only',
    effect: 'Logs findings in Security findings without blocking or changing prompts.',
  },
  {
    id: 'disabled',
    label: 'Off',
    effect: 'Turns off prompt injection screening and sensitive data masking for everyone.',
  },
];

function formatArmorModeLabel(mode: ModelArmorMode): string {
  switch (mode) {
    case 'enforce_mask':
      return 'Enforce and mask';
    case 'observe_only':
      return 'Observe only';
    case 'disabled':
      return 'Off';
  }
}

export function GuardrailsPage() {
  const { can, capabilities, tree, reloadTree, refresh } = useSession();
  const { pushToast } = useToast();

  const canEdit = can.canManageSettingsAndGuardrails || capabilities.authMode === 'dev_open';
  const org = tree?.organizations[0] ?? null;

  const [settings, setSettings] = useState<OpsSettings | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  // Section 1: Prompt protection
  const [modelArmorMode, setModelArmorMode] = useState<ModelArmorMode>('enforce_mask');
  const [modelArmorTemplateId, setModelArmorTemplateId] = useState('');
  const [savingArmor, setSavingArmor] = useState(false);

  // Section 2: Budget and outage safety
  const [enforcementMode, setEnforcementMode] = useState<BudgetEnforcementMode>('enforce');
  const [autoDowngradeEnabled, setAutoDowngradeEnabled] = useState(true);
  const [downgradeTargetModelId, setDowngradeTargetModelId] = useState<string>('');
  const [failClosedOnRedisError, setFailClosedOnRedisError] = useState(true);
  const [savingSafety, setSavingSafety] = useState(false);

  // Section 3: Extra budget approvals
  const [topupAutoApproveMaxUsd, setTopupAutoApproveMaxUsd] = useState('');
  const [topupBuAdminThresholdUsd, setTopupBuAdminThresholdUsd] = useState('');
  const [topupOrgAdminThresholdUsd, setTopupOrgAdminThresholdUsd] = useState('');
  const [savingApprovals, setSavingApprovals] = useState(false);

  // Section 4: Unusual spend alerts
  const [runawayHourlyUsd, setRunawayHourlyUsd] = useState('15');
  const [runawayHourlyReq, setRunawayHourlyReq] = useState('30');
  const [savingAlerts, setSavingAlerts] = useState(false);

  // Section 5: External provider key policy
  const [allowManagedVaultApiKeys, setAllowManagedVaultApiKeys] = useState(true);
  const [savingVaultPolicy, setSavingVaultPolicy] = useState(false);

  // Detect any uniform custom org-level downgrade target override in org.policy.downgradeMap
  const initialDowngradeOverride = useMemo(() => {
    const map = org?.policy.downgradeMap;
    if (!map) return '';
    const values = Array.from(new Set(Object.values(map).filter(Boolean)));
    // Only treat as an explicit org-wide target if it points to a known enabled model
    return values.length === 1 ? values[0] : '';
  }, [org?.policy.downgradeMap]);

  const hydrate = useCallback(
    (s: OpsSettings) => {
      setModelArmorMode(s.modelArmorMode);
      setModelArmorTemplateId(s.modelArmorTemplateId);
      setAutoDowngradeEnabled(s.autoDowngradeEnabled);
      setFailClosedOnRedisError(s.failClosedOnRedisError);
      setTopupAutoApproveMaxUsd(
        s.topupAutoApproveMaxUsd !== null && s.topupAutoApproveMaxUsd !== undefined
          ? String(s.topupAutoApproveMaxUsd)
          : '',
      );
      setTopupBuAdminThresholdUsd(
        s.topupBuAdminThresholdUsd !== null && s.topupBuAdminThresholdUsd !== undefined
          ? String(s.topupBuAdminThresholdUsd)
          : '',
      );
      setTopupOrgAdminThresholdUsd(
        s.topupOrgAdminThresholdUsd !== null && s.topupOrgAdminThresholdUsd !== undefined
          ? String(s.topupOrgAdminThresholdUsd)
          : '',
      );
      setRunawayHourlyUsd(String(s.runawayHourlyUsdThreshold ?? 15));
      setRunawayHourlyReq(String(s.runawayHourlyReqThreshold ?? 30));
      setAllowManagedVaultApiKeys(s.allowManagedVaultApiKeys ?? true);
    },
    [],
  );

  useEffect(() => {
    if (org) {
      setEnforcementMode(org.policy.enforcementMode === 'shadow' ? 'shadow' : 'enforce');
      setDowngradeTargetModelId(initialDowngradeOverride);
    }
  }, [org, initialDowngradeOverride]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [s, m] = await Promise.all([getOpsSettings(), getModels().catch(() => [])]);
      setSettings(s);
      setModels(m);
      hydrate(s);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Guardrails could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [hydrate]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const enabledModels = useMemo(() => models.filter((m) => m.enabled), [models]);
  const modelNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of models) map.set(m.modelId, m.displayName);
    return map;
  }, [models]);

  const armorDirty = Boolean(
    settings &&
      (modelArmorMode !== settings.modelArmorMode ||
        modelArmorTemplateId.trim() !== settings.modelArmorTemplateId),
  );

  const savedEnforcement: BudgetEnforcementMode =
    org?.policy.enforcementMode === 'shadow' ? 'shadow' : 'enforce';
  const safetyDirty = Boolean(
    settings &&
      (autoDowngradeEnabled !== settings.autoDowngradeEnabled ||
        failClosedOnRedisError !== settings.failClosedOnRedisError ||
        (org !== null && enforcementMode !== savedEnforcement) ||
        (org !== null && downgradeTargetModelId !== initialDowngradeOverride)),
  );

  const approvalsDirty = Boolean(
    settings &&
      (topupAutoApproveMaxUsd !==
        (settings.topupAutoApproveMaxUsd !== null && settings.topupAutoApproveMaxUsd !== undefined
          ? String(settings.topupAutoApproveMaxUsd)
          : '') ||
        topupBuAdminThresholdUsd !==
          (settings.topupBuAdminThresholdUsd !== null &&
          settings.topupBuAdminThresholdUsd !== undefined
            ? String(settings.topupBuAdminThresholdUsd)
            : '') ||
        topupOrgAdminThresholdUsd !==
          (settings.topupOrgAdminThresholdUsd !== null &&
          settings.topupOrgAdminThresholdUsd !== undefined
            ? String(settings.topupOrgAdminThresholdUsd)
            : '')),
  );

  const alertsDirty = Boolean(
    settings &&
      (runawayHourlyUsd !== String(settings.runawayHourlyUsdThreshold ?? 15) ||
        runawayHourlyReq !== String(settings.runawayHourlyReqThreshold ?? 30)),
  );

  const vaultDirty = Boolean(
    settings && allowManagedVaultApiKeys !== (settings.allowManagedVaultApiKeys ?? true),
  );

  useUnsavedChangesGuard(
    canEdit && (armorDirty || safetyDirty || approvalsDirty || alertsDirty || vaultDirty),
  );

  async function handleSaveConflict() {
    pushToast({
      variant: 'warning',
      title: 'Settings changed elsewhere',
      description: 'Reloaded the latest saved values so nothing is overwritten.',
    });
    await loadData();
  }

  async function saveArmorSection() {
    if (!canEdit || !settings) return;
    if (modelArmorMode !== 'disabled' && !modelArmorTemplateId.trim()) {
      pushToast({
        variant: 'error',
        title: 'Enter a Model Armor template ID',
      });
      return;
    }
    setSavingArmor(true);
    try {
      const updated = await updateOpsSettings({
        modelArmorMode,
        modelArmorTemplateId: modelArmorTemplateId.trim(),
        expectedUpdatedAt: settings.updatedAt,
      });
      setSettings(updated);
      hydrate(updated);
      await refresh();
      pushToast({
        variant: 'success',
        title: 'Prompt protection saved',
        description: `Model Armor is now set to ${formatArmorModeLabel(updated.modelArmorMode).toLowerCase()}.`,
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'STALE_SETTINGS')) {
        await handleSaveConflict();
      } else {
        pushToast({
          variant: 'error',
          title: 'Could not save prompt protection',
          description: err instanceof Error ? err.message : 'Save failed.',
        });
      }
    } finally {
      setSavingArmor(false);
    }
  }

  async function saveSafetySection() {
    if (!canEdit || !settings) return;
    setSavingSafety(true);
    try {
      const opsChanged =
        autoDowngradeEnabled !== settings.autoDowngradeEnabled ||
        failClosedOnRedisError !== settings.failClosedOnRedisError;
      if (opsChanged) {
        const updated = await updateOpsSettings({
          autoDowngradeEnabled,
          failClosedOnRedisError,
          expectedUpdatedAt: settings.updatedAt,
        });
        setSettings(updated);
        hydrate(updated);
      }

      const orgPolicyChanged =
        org !== null &&
        (enforcementMode !== savedEnforcement ||
          downgradeTargetModelId !== initialDowngradeOverride);
      if (orgPolicyChanged && org) {
        const nextDowngradeMap: Record<string, string> = {};
        if (downgradeTargetModelId) {
          for (const m of enabledModels) {
            if (m.modelId !== downgradeTargetModelId) {
              nextDowngradeMap[m.modelId] = downgradeTargetModelId;
            }
          }
        }
        await upsertBudgetPolicy('org', org.orgId, {
          monthlyUsdLimit: org.policy.monthlyUsdLimit,
          monthlyUncapped: org.policy.monthlyUncapped,
          dailyUsdLimit: org.policy.dailyUsdLimit,
          alertPct1: org.policy.alertPct1,
          alertPct2: org.policy.alertPct2,
          downgradePct: org.policy.downgradePct,
          hardStopPct: org.policy.hardStopPct,
          downgradeMap: nextDowngradeMap,
          resetTimezone: org.policy.resetTimezone,
          tpmLimit: org.policy.tpmLimit,
          rpmLimit: org.policy.rpmLimit,
          maxParallelRequests: org.policy.maxParallelRequests,
          allowedModelIds: org.policy.allowedModelIds,
          allowedMcpServers: org.policy.allowedMcpServers,
          blockedMcpServers: org.policy.blockedMcpServers,
          blockedTools: org.policy.blockedTools,
          maxToolSchemaEstTokens: org.policy.maxToolSchemaEstTokens,
          maxInputTokensPerRequest: org.policy.maxInputTokensPerRequest,
          maxCostUsdPerRequest: org.policy.maxCostUsdPerRequest,
          enforcementMode,
        });
        await reloadTree();
      }

      await refresh();
      pushToast({
        variant: 'success',
        title: 'Budget and outage safety saved',
        description: 'Changes take effect within 15 seconds.',
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'STALE_SETTINGS')) {
        await handleSaveConflict();
      } else {
        pushToast({
          variant: 'error',
          title: 'Could not save budget safety settings',
          description: err instanceof Error ? err.message : 'Save failed.',
        });
      }
    } finally {
      setSavingSafety(false);
    }
  }

  async function saveApprovalsSection() {
    if (!canEdit || !settings) return;
    const parsedAuto = topupAutoApproveMaxUsd.trim() !== '' ? Number(topupAutoApproveMaxUsd) : null;
    const parsedBu = topupBuAdminThresholdUsd.trim() !== '' ? Number(topupBuAdminThresholdUsd) : null;
    const parsedOrg =
      topupOrgAdminThresholdUsd.trim() !== '' ? Number(topupOrgAdminThresholdUsd) : null;

    if (
      (parsedAuto !== null && (!Number.isFinite(parsedAuto) || parsedAuto < 0)) ||
      (parsedBu !== null && (!Number.isFinite(parsedBu) || parsedBu < 0)) ||
      (parsedOrg !== null && (!Number.isFinite(parsedOrg) || parsedOrg < 0))
    ) {
      pushToast({
        variant: 'error',
        title: 'Check the approval amounts',
        description: 'Enter non-negative dollar amounts, or leave a field blank to turn off that step.',
      });
      return;
    }

    setSavingApprovals(true);
    try {
      const updated = await updateOpsSettings({
        topupAutoApproveMaxUsd: parsedAuto,
        topupBuAdminThresholdUsd: parsedBu,
        topupOrgAdminThresholdUsd: parsedOrg,
        expectedUpdatedAt: settings.updatedAt,
      });
      setSettings(updated);
      hydrate(updated);
      pushToast({
        variant: 'success',
        title: 'Extra budget approval rules saved',
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'STALE_SETTINGS')) {
        await handleSaveConflict();
      } else {
        pushToast({
          variant: 'error',
          title: 'Could not save approval rules',
          description: err instanceof Error ? err.message : 'Save failed.',
        });
      }
    } finally {
      setSavingApprovals(false);
    }
  }

  async function saveAlertsSection() {
    if (!canEdit || !settings) return;
    const parsedUsd = Number(runawayHourlyUsd);
    const parsedReq = Number(runawayHourlyReq);
    if (!Number.isFinite(parsedUsd) || parsedUsd < 1 || !Number.isFinite(parsedReq) || parsedReq < 5) {
      pushToast({
        variant: 'error',
        title: 'Check the alert thresholds',
        description: 'Hourly spend must be at least $1 and hourly requests at least 5.',
      });
      return;
    }

    setSavingAlerts(true);
    try {
      const updated = await updateOpsSettings({
        runawayHourlyUsdThreshold: Math.max(1, Math.min(1000, parsedUsd)),
        runawayHourlyReqThreshold: Math.max(5, Math.min(1000, Math.round(parsedReq))),
        expectedUpdatedAt: settings.updatedAt,
      });
      setSettings(updated);
      hydrate(updated);
      pushToast({
        variant: 'success',
        title: 'Unusual spend alert thresholds saved',
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'STALE_SETTINGS')) {
        await handleSaveConflict();
      } else {
        pushToast({
          variant: 'error',
          title: 'Could not save alert thresholds',
          description: err instanceof Error ? err.message : 'Save failed.',
        });
      }
    } finally {
      setSavingAlerts(false);
    }
  }

  async function saveVaultPolicySection() {
    if (!canEdit || !settings) return;
    setSavingVaultPolicy(true);
    try {
      const updated = await updateOpsSettings({
        allowManagedVaultApiKeys,
        expectedUpdatedAt: settings.updatedAt,
      });
      setSettings(updated);
      hydrate(updated);
      await refresh();
      pushToast({
        variant: 'success',
        title: 'External provider key policy saved',
        description: updated.allowManagedVaultApiKeys
          ? 'Both Google Cloud Secret Manager and the managed encrypted vault are allowed.'
          : 'External keys must now reference Google Cloud Secret Manager.',
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'STALE_SETTINGS')) {
        await handleSaveConflict();
      } else {
        pushToast({
          variant: 'error',
          title: 'Could not save key policy',
          description: err instanceof Error ? err.message : 'Save failed.',
        });
      }
    } finally {
      setSavingVaultPolicy(false);
    }
  }

  function handleSelectArmorMode(nextMode: ModelArmorMode) {
    if (!canEdit) return;
    if (nextMode === 'disabled' && modelArmorMode !== 'disabled') {
      setPendingConfirm({
        title: 'Turn off Model Armor prompt protection?',
        body: 'Prompt injection screening and sensitive data masking will stop for everyone until turned back on.',
        confirmLabel: 'Turn off Model Armor',
        danger: true,
        onConfirm: () => setModelArmorMode('disabled'),
      });
      return;
    }
    setModelArmorMode(nextMode);
  }

  function handleSelectEnforcementMode(nextMode: BudgetEnforcementMode) {
    if (!canEdit) return;
    if (nextMode === 'shadow' && enforcementMode === 'enforce') {
      setPendingConfirm({
        title: 'Switch to watch-only mode?',
        body: 'Budget caps will no longer stop or downgrade requests. Breaches are still logged for review.',
        confirmLabel: 'Switch to watch-only',
        danger: true,
        onConfirm: () => setEnforcementMode('shadow'),
      });
      return;
    }
    setEnforcementMode(nextMode);
  }

  function handleToggleFailClosed(next: boolean) {
    if (!canEdit) return;
    if (!next && failClosedOnRedisError) {
      setPendingConfirm({
        title: 'Allow requests during a budget service outage?',
        body: 'If the live budget check cannot be reached, requests will continue without checking caps until the service recovers.',
        confirmLabel: 'Allow during outages',
        danger: true,
        onConfirm: () => setFailClosedOnRedisError(false),
      });
      return;
    }
    setFailClosedOnRedisError(next);
  }

  function handleToggleAutoDowngrade(next: boolean) {
    if (!canEdit) return;
    if (!next && autoDowngradeEnabled) {
      setPendingConfirm({
        title: 'Turn off 90% auto-downgrade?',
        body: 'People approaching their cap will stay on higher-cost models and hit their hard stop sooner.',
        confirmLabel: 'Turn off auto-downgrade',
        onConfirm: () => setAutoDowngradeEnabled(false),
      });
      return;
    }
    setAutoDowngradeEnabled(next);
  }

  return (
    <div className="space-y-8" data-testid="guardrails-page">
      <PageHeader
        title="Guardrails"
        lede="Organization-wide limits and safety rules that protect prompts, budgets, and provider keys."
      />

      {!canEdit ? <ReadOnlyNotice /> : null}

      {loading && !settings ? (
        <div className="space-y-8">
          <Skeleton className="h-36 w-full" />
          <Skeleton className="h-44 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : error && !settings ? (
        <LoadError what="Guardrails" detail={error} onRetry={() => void loadData()} />
      ) : settings ? (
        <div className="space-y-8">
          {/* 1. Prompt protection */}
          <SettingsSection
            title="Prompt protection"
            hint="Screens prompts with Google Cloud Model Armor for injection attempts and sensitive data before they reach a model."
            canEdit={canEdit}
            dirty={armorDirty}
            saving={savingArmor}
            saveLabel="Save prompt protection"
            onSave={() => void saveArmorSection()}
            onReset={() => {
              setModelArmorMode(settings.modelArmorMode);
              setModelArmorTemplateId(settings.modelArmorTemplateId);
            }}
          >
            {!canEdit ? (
              <ReadOnlySettingRows
                rows={[
                  {
                    label: 'Model Armor mode',
                    hint: 'Determines whether suspicious prompts are masked, logged only, or left unchecked.',
                    value: formatArmorModeLabel(settings.modelArmorMode),
                  },
                  {
                    label: 'Model Armor template ID',
                    hint: 'Template applied to incoming prompts.',
                    value: settings.modelArmorTemplateId ? (
                      <span className="font-code">{settings.modelArmorTemplateId}</span>
                    ) : (
                      'Not set'
                    ),
                  },
                ]}
              />
            ) : (
              <div className="space-y-4">
                <div
                  role="radiogroup"
                  aria-label="Model Armor mode"
                  className="grid grid-cols-1 gap-3 sm:grid-cols-3"
                >
                  {ARMOR_MODES.map((opt) => {
                    const selected = modelArmorMode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        id={`armor-mode-${opt.id}`}
                        data-testid={`armor-mode-${opt.id}`}
                        role="radio"
                        aria-checked={selected}
                        onClick={() => handleSelectArmorMode(opt.id)}
                        className={cn(
                          'rounded-xl border p-3.5 text-left transition-colors',
                          selected
                            ? 'border-plot bg-accent-subtle/50'
                            : 'border-line bg-card hover:bg-surface-hover',
                        )}
                      >
                        <p className="text-body font-semibold text-ink">{opt.label}</p>
                        <p className="mt-1 text-small text-mid">{opt.effect}</p>
                      </button>
                    );
                  })}
                </div>

                <div className="max-w-xl">
                  <label htmlFor="ops-armor-template" className="ledger-label whitespace-normal">
                    Model Armor template ID
                  </label>
                  <input
                    id="ops-armor-template"
                    type="text"
                    value={modelArmorTemplateId}
                    onChange={(e) => setModelArmorTemplateId(e.target.value)}
                    placeholder="projects/my-project/locations/asia-southeast1/templates/default"
                    className="ledger-input font-code"
                  />
                  <p className="ledger-hint">
                    Applied to every prompt sent through the gateway when Model Armor is active.
                  </p>
                </div>
              </div>
            )}
          </SettingsSection>

          {/* 2. Budget and outage safety */}
          <SettingsSection
            title="Budget and outage safety"
            hint="Controls what happens when people approach their budget cap or when the live budget service cannot be reached."
            canEdit={canEdit}
            dirty={safetyDirty}
            saving={savingSafety}
            saveLabel="Save budget safety"
            onSave={() => void saveSafetySection()}
            onReset={() => {
              setAutoDowngradeEnabled(settings.autoDowngradeEnabled);
              setFailClosedOnRedisError(settings.failClosedOnRedisError);
              setEnforcementMode(savedEnforcement);
              setDowngradeTargetModelId(initialDowngradeOverride);
            }}
          >
            {!canEdit ? (
              <ReadOnlySettingRows
                rows={[
                  {
                    label: 'Budget enforcement',
                    hint: 'Whether budget caps stop and downgrade requests, or only record what would have happened.',
                    value: savedEnforcement === 'shadow' ? 'Watch only' : 'Enforce limits',
                  },
                  {
                    label: 'Auto-downgrade at 90% budget',
                    hint: 'Moves higher-cost models to a cheaper model between 90% and 100% of a cap.',
                    value: settings.autoDowngradeEnabled ? 'On' : 'Off',
                  },
                  {
                    label: 'Target cheaper model',
                    hint: 'Cheaper model used when auto-downgrade runs.',
                    value: initialDowngradeOverride
                      ? (modelNameById.get(initialDowngradeOverride) ?? initialDowngradeOverride)
                      : 'Per-model setting from Models',
                  },
                  {
                    label: 'Fail closed during budget service outage',
                    hint: 'Blocks requests if the live budget check cannot confirm remaining headroom.',
                    value: settings.failClosedOnRedisError ? 'On (block requests)' : 'Off (allow requests)',
                  },
                ]}
              />
            ) : (
              <div className="divide-y divide-line border-y border-line">
                {/* Enforce vs watch-only */}
                <div className="space-y-2.5 py-4">
                  <div>
                    <p className="text-body font-medium text-ink">Budget enforcement mode</p>
                    <p className="text-small text-muted">
                      Choose whether organization caps stop requests at 100% or run in watch-only
                      mode while you verify caps.
                    </p>
                  </div>
                  <div
                    role="radiogroup"
                    aria-label="Budget enforcement mode"
                    className="grid max-w-2xl grid-cols-1 gap-2.5 sm:grid-cols-2"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={enforcementMode === 'enforce'}
                      data-testid="guardrail-mode-enforce"
                      onClick={() => handleSelectEnforcementMode('enforce')}
                      className={cn(
                        'rounded-xl border p-3 text-left transition-colors',
                        enforcementMode === 'enforce'
                          ? 'border-plot bg-accent-subtle/50'
                          : 'border-line bg-card hover:bg-surface-hover',
                      )}
                    >
                      <p className="text-body font-semibold text-ink">Enforce limits</p>
                      <p className="mt-0.5 text-small text-mid">
                        Downgrades at 90% and stops requests at 100% of any budget cap.
                      </p>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={enforcementMode === 'shadow'}
                      data-testid="guardrail-mode-shadow"
                      onClick={() => handleSelectEnforcementMode('shadow')}
                      className={cn(
                        'rounded-xl border p-3 text-left transition-colors',
                        enforcementMode === 'shadow'
                          ? 'border-plot bg-accent-subtle/50'
                          : 'border-line bg-card hover:bg-surface-hover',
                      )}
                    >
                      <p className="text-body font-semibold text-ink">Watch only</p>
                      <p className="mt-0.5 text-small text-mid">
                        Lets all requests through while logging which ones would have been stopped.
                      </p>
                    </button>
                  </div>
                </div>

                {/* Auto-downgrade at 90% + target model */}
                <div className="space-y-3 py-4">
                  <div className="flex items-start justify-between gap-6">
                    <div>
                      <p className="text-body font-medium text-ink">
                        Auto-downgrade at 90% to a cheaper model
                      </p>
                      <p className="mt-0.5 text-small text-muted">
                        Between 90% and 100% of a budget cap, higher-cost models automatically
                        switch to a cheaper model so people can keep working.
                      </p>
                    </div>
                    <ToggleSwitch
                      id="toggle-auto-downgrade"
                      testId="toggle-auto-downgrade"
                      label="Auto-downgrade at 90% to a cheaper model"
                      checked={autoDowngradeEnabled}
                      onChange={handleToggleAutoDowngrade}
                    />
                  </div>

                  {autoDowngradeEnabled ? (
                    <div className="max-w-md space-y-1.5">
                      <label
                        htmlFor="guardrails-downgrade-target"
                        className="ledger-label whitespace-normal"
                      >
                        Target cheaper model
                      </label>
                      <select
                        id="guardrails-downgrade-target"
                        value={downgradeTargetModelId}
                        onChange={(e) => setDowngradeTargetModelId(e.target.value)}
                        className="ledger-input"
                      >
                        <option value="">Use each model&apos;s setting from Models</option>
                        {enabledModels.map((m) => (
                          <option key={m.modelId} value={m.modelId}>
                            Always switch to {m.displayName}
                          </option>
                        ))}
                      </select>
                      <p className="ledger-hint">
                        You can also set a different fallback per model in{' '}
                        <Link to={{ page: 'models' }} className={linkClass}>
                          Models
                        </Link>
                        .
                      </p>
                    </div>
                  ) : null}
                </div>

                {/* Fail closed */}
                <div className="flex items-start justify-between gap-6 py-4">
                  <div>
                    <p className="text-body font-medium text-ink">
                      Fail closed when budget service is unavailable
                    </p>
                    <p className="mt-0.5 text-small text-muted">
                      Blocks new requests if the live budget check cannot be reached, preventing
                      untracked spend during an outage.
                    </p>
                  </div>
                  <ToggleSwitch
                    id="toggle-fail-closed"
                    testId="toggle-fail-closed"
                    label="Fail closed when budget service is unavailable"
                    checked={failClosedOnRedisError}
                    onChange={handleToggleFailClosed}
                  />
                </div>
              </div>
            )}
          </SettingsSection>

          {/* 3. Extra budget approvals */}
          <SettingsSection
            title="Extra budget approvals"
            hint="Controls when requests for extra budget approve automatically or require unit or organization admin review. Leave blank to skip a tier."
            canEdit={canEdit}
            dirty={approvalsDirty}
            saving={savingApprovals}
            saveLabel="Save approval rules"
            onSave={() => void saveApprovalsSection()}
            onReset={() => {
              setTopupAutoApproveMaxUsd(
                settings.topupAutoApproveMaxUsd !== null &&
                  settings.topupAutoApproveMaxUsd !== undefined
                  ? String(settings.topupAutoApproveMaxUsd)
                  : '',
              );
              setTopupBuAdminThresholdUsd(
                settings.topupBuAdminThresholdUsd !== null &&
                  settings.topupBuAdminThresholdUsd !== undefined
                  ? String(settings.topupBuAdminThresholdUsd)
                  : '',
              );
              setTopupOrgAdminThresholdUsd(
                settings.topupOrgAdminThresholdUsd !== null &&
                  settings.topupOrgAdminThresholdUsd !== undefined
                  ? String(settings.topupOrgAdminThresholdUsd)
                  : '',
              );
            }}
            testId="ops-topup-approval-policy"
          >
            {!canEdit ? (
              <ReadOnlySettingRows
                rows={[
                  {
                    label: 'Auto-approve ceiling',
                    hint: 'Requests up to this amount approve immediately without waiting.',
                    value:
                      settings.topupAutoApproveMaxUsd !== null &&
                      settings.topupAutoApproveMaxUsd !== undefined
                        ? formatDisplayCurrency(settings.topupAutoApproveMaxUsd, { decimals: 0 })
                        : 'Off',
                  },
                  {
                    label: 'Unit admin ceiling',
                    hint: 'Requests above this amount escalate to a business unit admin.',
                    value:
                      settings.topupBuAdminThresholdUsd !== null &&
                      settings.topupBuAdminThresholdUsd !== undefined
                        ? formatDisplayCurrency(settings.topupBuAdminThresholdUsd, { decimals: 0 })
                        : 'Not set',
                  },
                  {
                    label: 'Organization admin threshold',
                    hint: 'Requests above this amount require organization admin sign-off.',
                    value:
                      settings.topupOrgAdminThresholdUsd !== null &&
                      settings.topupOrgAdminThresholdUsd !== undefined
                        ? formatDisplayCurrency(settings.topupOrgAdminThresholdUsd, { decimals: 0 })
                        : 'Not set',
                  },
                ]}
              />
            ) : (
              <div className="grid grid-cols-1 gap-5 sm:grid-cols-3">
                <div>
                  <label htmlFor="ops-topup-auto-approve" className="ledger-label whitespace-normal">
                    Auto-approve ceiling (USD)
                  </label>
                  <input
                    id="ops-topup-auto-approve"
                    data-testid="ops-topup-auto-approve"
                    type="number"
                    min="0"
                    max="500000"
                    step="1"
                    placeholder="Off"
                    value={topupAutoApproveMaxUsd}
                    onChange={(e) => setTopupAutoApproveMaxUsd(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    Requests at or below this amount approve immediately.
                  </p>
                </div>

                <div>
                  <label htmlFor="ops-topup-bu-threshold" className="ledger-label whitespace-normal">
                    Unit admin ceiling (USD)
                  </label>
                  <input
                    id="ops-topup-bu-threshold"
                    data-testid="ops-topup-bu-threshold"
                    type="number"
                    min="0"
                    max="500000"
                    step="1"
                    placeholder="e.g. 250"
                    value={topupBuAdminThresholdUsd}
                    onChange={(e) => setTopupBuAdminThresholdUsd(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    Requests above this amount go to a business unit admin.
                  </p>
                </div>

                <div>
                  <label htmlFor="ops-topup-org-threshold" className="ledger-label whitespace-normal">
                    Organization admin threshold (USD)
                  </label>
                  <input
                    id="ops-topup-org-threshold"
                    data-testid="ops-topup-org-threshold"
                    type="number"
                    min="0"
                    max="500000"
                    step="1"
                    placeholder="e.g. 1000"
                    value={topupOrgAdminThresholdUsd}
                    onChange={(e) => setTopupOrgAdminThresholdUsd(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    Requests above this amount need organization admin sign-off.
                  </p>
                </div>
              </div>
            )}
          </SettingsSection>

          {/* 4. Unusual spend alerts */}
          <SettingsSection
            title="Unusual spend alerts"
            hint="Flags sudden single-person spikes in Inbox so runaway agent loops are caught quickly."
            canEdit={canEdit}
            dirty={alertsDirty}
            saving={savingAlerts}
            saveLabel="Save alert thresholds"
            onSave={() => void saveAlertsSection()}
            onReset={() => {
              setRunawayHourlyUsd(String(settings.runawayHourlyUsdThreshold ?? 15));
              setRunawayHourlyReq(String(settings.runawayHourlyReqThreshold ?? 30));
            }}
          >
            {!canEdit ? (
              <ReadOnlySettingRows
                rows={[
                  {
                    label: 'Hourly spend alert',
                    hint: 'Flags one person spending more than this in a single hour.',
                    value: formatDisplayCurrency(settings.runawayHourlyUsdThreshold ?? 15, {
                      decimals: 0,
                    }),
                  },
                  {
                    label: 'Hourly request alert',
                    hint: 'Flags one person sending more than this many requests in a single hour.',
                    value: `${(settings.runawayHourlyReqThreshold ?? 30).toLocaleString('en-US')} requests`,
                  },
                ]}
              />
            ) : (
              <div className="grid max-w-2xl grid-cols-1 gap-5 sm:grid-cols-2">
                <div>
                  <label htmlFor="ops-runaway-usd" className="ledger-label whitespace-normal">
                    Hourly spend threshold (USD)
                  </label>
                  <input
                    id="ops-runaway-usd"
                    data-testid="ops-runaway-usd"
                    type="number"
                    min="1"
                    max="1000"
                    step="1"
                    value={runawayHourlyUsd}
                    onChange={(e) => setRunawayHourlyUsd(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    Creates a spend alert when one person exceeds this amount in one hour.
                  </p>
                </div>

                <div>
                  <label htmlFor="ops-runaway-req" className="ledger-label whitespace-normal">
                    Hourly request threshold
                  </label>
                  <input
                    id="ops-runaway-req"
                    data-testid="ops-runaway-req"
                    type="number"
                    min="5"
                    max="1000"
                    step="5"
                    value={runawayHourlyReq}
                    onChange={(e) => setRunawayHourlyReq(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    Creates a spend alert when one person sends more requests than this in one hour.
                  </p>
                </div>
              </div>
            )}
          </SettingsSection>

          {/* 5. External provider key policy */}
          <SettingsSection
            title="External provider key policy"
            hint="Controls where API keys for models hosted outside Google Cloud may be stored."
            canEdit={canEdit}
            dirty={vaultDirty}
            saving={savingVaultPolicy}
            saveLabel="Save key policy"
            onSave={() => void saveVaultPolicySection()}
            onReset={() => setAllowManagedVaultApiKeys(settings.allowManagedVaultApiKeys ?? true)}
            extraAction={
              can.canManageModelsAndVault ? (
                <Link to={{ page: 'models', view: 'credentials' }} className={linkClass}>
                  Manage provider keys
                </Link>
              ) : null
            }
            testId="ops-external-vault-policy-card"
          >
            {!canEdit ? (
              <ReadOnlySettingRows
                rows={[
                  {
                    label: 'External key storage',
                    hint: 'Keyless Vertex AI models are unaffected by this rule.',
                    value: settings.allowManagedVaultApiKeys
                      ? 'Google Cloud Secret Manager or encrypted vault'
                      : 'Google Cloud Secret Manager only',
                  },
                ]}
              />
            ) : (
              <div className="flex items-start justify-between gap-6 border-y border-line py-4">
                <div>
                  <p className="text-body font-medium text-ink">
                    Allow managed encrypted vault for external provider keys
                  </p>
                  <p className="mt-0.5 text-small text-muted">
                    When off, external models can only use secrets stored in Google Cloud Secret
                    Manager. Keyless Vertex AI models are unaffected.
                  </p>
                </div>
                <ToggleSwitch
                  id="toggle-allow-managed-vault-api-keys"
                  testId="toggle-allow-managed-vault-api-keys"
                  label="Allow managed encrypted vault for external provider keys"
                  checked={allowManagedVaultApiKeys}
                  onChange={setAllowManagedVaultApiKeys}
                />
              </div>
            )}
          </SettingsSection>
        </div>
      ) : null}

      {pendingConfirm ? (
        <Dialog
          title={pendingConfirm.title}
          onClose={() => setPendingConfirm(null)}
          testId="impact-confirmation-dialog"
          footer={
            <>
              <button
                type="button"
                onClick={() => setPendingConfirm(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="btn-impact-confirm-proceed"
                onClick={() => {
                  const fn = pendingConfirm.onConfirm;
                  setPendingConfirm(null);
                  fn();
                }}
                className={pendingConfirm.danger ? 'ledger-btn-danger' : 'ledger-btn-secondary'}
              >
                {pendingConfirm.confirmLabel}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">{pendingConfirm.body}</p>
        </Dialog>
      ) : null}
    </div>
  );
}
