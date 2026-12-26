import { useMemo } from 'react';
import { isModelSelectableForRouting, type BudgetEnforcementMode, type ModelCatalogEntry, type OrgNode } from '@agy/shared';
import { ArrowRightLeft, Lock, OctagonX, Wallet } from 'lucide-react';
import { upsertBudgetPolicy } from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { ToggleSwitch } from '../settings/SettingsShared';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Segmented } from '../ui/KpiTabs';
import { linkClass } from '../ui/Page';
import { SaveBar, SettingRow } from './SettingRow';
import { useConfirm } from './useConfirm';
import { saveSettings, useDraft, useSave, type GuardrailCardProps } from './useGuardrailSettings';

const MODES = [
  { id: 'enforce', label: 'Enforce caps', testId: 'guardrail-mode-enforce' },
  { id: 'shadow', label: 'Monitor only', testId: 'guardrail-mode-shadow' },
] as const;

/** One cheaper model for everything, when the organization's budget names exactly one. */
export function commonCheaperModel(org: OrgNode | null): string {
  const targets = new Set(Object.values(org?.policy.downgradeMap ?? {}).filter(Boolean));
  return targets.size === 1 ? [...targets][0] : '';
}

/** What a budget does when it fills up, and when it cannot be checked. */
export function BudgetSafetyCard({
  settings,
  canEdit,
  onSaved,
  onStale,
  org,
  models,
}: GuardrailCardProps & { org: OrgNode | null; models: readonly ModelCatalogEntry[] }) {
  const { refresh, reloadTree } = useSession();
  const { ask, dialog } = useConfirm();
  const { saving, run } = useSave(onStale);
  const savedMode: BudgetEnforcementMode = org?.policy.enforcementMode === 'shadow' ? 'shadow' : 'enforce';
  const savedTarget = useMemo(() => commonCheaperModel(org), [org]);
  const { draft, dirty, set, discard } = useDraft(
    {
      mode: savedMode,
      cheaper: settings.autoDowngradeEnabled,
      target: savedTarget,
      failClosed: settings.failClosedOnRedisError,
    },
    canEdit,
  );
  const enabled = models.filter((m) => isModelSelectableForRouting(m));
  const from = org?.policy.downgradePct ?? 90;
  const stopAt = org?.policy.hardStopPct ?? 100;

  const chooseMode = (mode: BudgetEnforcementMode) =>
    mode === 'shadow' && draft.mode === 'enforce'
      ? ask({
          title: 'Switch budgets to monitor-only mode?',
          body: 'Budget caps will no longer block requests or auto-downgrade models. Threshold breaches will continue to be logged.',
          confirmLabel: 'Switch to monitor only',
          danger: true,
          onConfirm: () => set({ mode }),
        })
      : set({ mode });
  const chooseFailClosed = (failClosed: boolean) =>
    !failClosed && draft.failClosed
      ? ask({
          title: 'Allow requests during budget service outages?',
          body: 'If the budget service is unavailable, requests will proceed without cap enforcement until service recovers.',
          confirmLabel: 'Allow during outages',
          danger: true,
          onConfirm: () => set({ failClosed }),
        })
      : set({ failClosed });
  const chooseCheaper = (cheaper: boolean) =>
    !cheaper && draft.cheaper
      ? ask({
          title: 'Disable automatic model downgrade?',
          body: 'Users nearing their budget cap will remain on higher-cost models and hit their hard stop sooner.',
          confirmLabel: 'Disable auto-downgrade',
          onConfirm: () => set({ cheaper }),
        })
      : set({ cheaper });

  const save = () =>
    void run(async () => {
      if (draft.cheaper !== settings.autoDowngradeEnabled || draft.failClosed !== settings.failClosedOnRedisError) {
        onSaved(await saveSettings(settings, { autoDowngradeEnabled: draft.cheaper, failClosedOnRedisError: draft.failClosed }));
      }
      if (org && (draft.mode !== savedMode || draft.target !== savedTarget)) {
        const p = org.policy;
        const downgradeMap: Record<string, string> =
          draft.target === savedTarget
            ? { ...p.downgradeMap }
            : draft.target
              ? Object.fromEntries(enabled.filter((m) => m.modelId !== draft.target).map((m) => [m.modelId, draft.target]))
              : {};
        await upsertBudgetPolicy('org', org.orgId, {
          monthlyUsdLimit: p.monthlyUsdLimit,
          monthlyUncapped: p.monthlyUncapped,
          dailyUsdLimit: p.dailyUsdLimit,
          alertPct1: p.alertPct1,
          alertPct2: p.alertPct2,
          downgradePct: p.downgradePct,
          hardStopPct: p.hardStopPct,
          downgradeMap,
          resetTimezone: p.resetTimezone,
          tpmLimit: p.tpmLimit,
          rpmLimit: p.rpmLimit,
          maxParallelRequests: p.maxParallelRequests,
          allowedModelIds: p.allowedModelIds,
          allowedMcpServers: p.allowedMcpServers,
          blockedMcpServers: p.blockedMcpServers,
          blockedTools: p.blockedTools,
          maxToolSchemaEstTokens: p.maxToolSchemaEstTokens,
          maxInputTokensPerRequest: p.maxInputTokensPerRequest,
          maxCostUsdPerRequest: p.maxCostUsdPerRequest,
          enforcementMode: draft.mode,
        });
        await reloadTree();
      }
      await refresh();
      return { title: 'Budget safety saved', description: 'Changes take effect within 15 seconds.' };
    }, 'Could not save budget safety');

  const targetName = models.find((m) => m.modelId === savedTarget)?.displayName ?? savedTarget;

  return (
    <Card
      span={6}
      wide
      icon={Wallet}
      title="Budget safety"
      info="Controls how strictly organization budget caps are enforced, and whether requests fail closed during a budget service outage."
      testId="budget-safety-card"
    >
      <SettingRow
        icon={OctagonX}
        wide
        title="Enforcement mode"
        detail={draft.mode === 'shadow' ? 'Monitor only' : `Hard stop at ${stopAt}%`}
        info="Monitor-only mode allows all requests through while logging which ones would have been downgraded or blocked. Useful when validating new caps."
        control={
          canEdit ? (
            <Segmented options={MODES} value={draft.mode} onChange={chooseMode} label="Enforcement mode" />
          ) : (
            <Chip tone={savedMode === 'shadow' ? 'warn' : 'good'}>{savedMode === 'shadow' ? 'Monitor only' : 'Enforce caps'}</Chip>
          )
        }
      />
      <SettingRow
        icon={ArrowRightLeft}
        title="Auto-downgrade"
        detail={`At ${from}%`}
        info="Routes users to a lower-cost fallback model once they reach the downgrade threshold. Select a global fallback here, or configure per-model fallbacks on the Models page."
        control={
          canEdit ? (
            <ToggleSwitch id="toggle-auto-downgrade" testId="toggle-auto-downgrade" label="Enable automatic model downgrade" checked={draft.cheaper} onChange={chooseCheaper} />
          ) : settings.autoDowngradeEnabled ? (
            'On'
          ) : (
            'Off'
          )
        }
      >
        {canEdit && draft.cheaper ? (
          <div className="anim-fade">
            <label htmlFor="guardrails-downgrade-target" className="ledger-label">
              Fallback model
            </label>
            <select id="guardrails-downgrade-target" value={draft.target} onChange={(e) => set({ target: e.target.value })} className="ledger-input max-w-md">
              <option value="">Use per-model fallback</option>
              {draft.target && !enabled.some((m) => m.modelId === draft.target) ? (
                <option value={draft.target}>{models.find((m) => m.modelId === draft.target)?.displayName ?? draft.target}</option>
              ) : null}
              {enabled.map((m) => (
                <option key={m.modelId} value={m.modelId}>
                  Always use {m.displayName}
                </option>
              ))}
            </select>
            <p className="mt-1.5 text-small">
              <Link to={{ page: 'models' }} className={linkClass}>
                Per-model settings
              </Link>
            </p>
          </div>
        ) : !canEdit ? (
          <p className="text-small text-mid">{targetName ? `Always use ${targetName}` : 'Use per-model fallback'}</p>
        ) : null}
      </SettingRow>
      <SettingRow
        icon={Lock}
        title="Fail-closed on budget outage"
        detail={draft.failClosed ? 'Block requests' : 'Allow requests'}
        info="When the live budget service cannot be reached, new requests are blocked so spend does not go uncounted."
        control={
          canEdit ? (
            <ToggleSwitch id="toggle-fail-closed" testId="toggle-fail-closed" label="Fail-closed during budget service outages" checked={draft.failClosed} onChange={chooseFailClosed} />
          ) : settings.failClosedOnRedisError ? (
            'On'
          ) : (
            'Off'
          )
        }
      />
      <SaveBar dirty={canEdit && dirty} saving={saving} label="Save budget safety" onSave={save} onDiscard={discard} />
      {dialog}
    </Card>
  );
}
