import { Fragment, useMemo } from 'react';
import {
  isModelSelectableForRouting,
  type BudgetEnforcementMode,
  type ModelCatalogEntry,
  type OpsSettings,
  type OrgNode,
} from '@agy/shared';
import { ArrowRight, ArrowRightLeft, Lock, OctagonX, Route, Wallet } from 'lucide-react';
import { upsertBudgetPolicy } from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { formatTierLabel } from '../../utils/format';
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

export interface BudgetSafetyDraft {
  mode: BudgetEnforcementMode;
  cheaper: boolean;
  target: string;
  failClosed: boolean;
}

/**
 * Executes the live save sequence for `BudgetSafetyCard`:
 * - Saves `autoDowngradeEnabled`, `defaultDowngradeModelId`, and `failClosedOnRedisError`
 *   to org ops settings (never mutating `org.policy.downgradeMap`).
 * - Updates `org` policy ONLY when `enforcementMode` changed.
 */
export async function commitBudgetSafetySave(params: {
  settings: OpsSettings;
  org: OrgNode | null;
  draft: BudgetSafetyDraft;
  savedMode: BudgetEnforcementMode;
  savedTarget: string;
  onSaved: (next: OpsSettings) => void;
  reloadTree: () => Promise<void>;
  refresh: () => Promise<void>;
}): Promise<{ settingsUpdated: boolean; orgPolicyUpdated: boolean }> {
  const { settings, org, draft, savedMode, savedTarget, onSaved, reloadTree, refresh } = params;
  let settingsUpdated = false;
  let orgPolicyUpdated = false;

  if (
    draft.cheaper !== settings.autoDowngradeEnabled ||
    draft.target !== savedTarget ||
    draft.failClosed !== settings.failClosedOnRedisError
  ) {
    onSaved(
      await saveSettings(settings, {
        autoDowngradeEnabled: draft.cheaper,
        defaultDowngradeModelId: draft.target || null,
        failClosedOnRedisError: draft.failClosed,
      }),
    );
    settingsUpdated = true;
  }

  if (org && draft.mode !== savedMode) {
    const p = org.policy;
    await upsertBudgetPolicy('org', org.orgId, {
      monthlyUsdLimit: p.monthlyUsdLimit,
      monthlyUncapped: p.monthlyUncapped,
      dailyUsdLimit: p.dailyUsdLimit,
      alertPct1: p.alertPct1,
      alertPct2: p.alertPct2,
      downgradePct: p.downgradePct,
      hardStopPct: p.hardStopPct,
      downgradeMap: p.downgradeMap,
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
      defaultMemberDailyUsdLimit: p.defaultMemberDailyUsdLimit,
      defaultMemberMonthlyUsdLimit: p.defaultMemberMonthlyUsdLimit,
      defaultMemberMonthlyUncapped: p.defaultMemberMonthlyUncapped,
      enforcementMode: draft.mode,
    });
    await reloadTree();
    orgPolicyUpdated = true;
  }

  await refresh();
  return { settingsUpdated, orgPolicyUpdated };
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
  const savedTarget = settings.defaultDowngradeModelId ?? '';
  const { draft, dirty, set, discard } = useDraft<BudgetSafetyDraft>(
    {
      mode: savedMode,
      cheaper: settings.autoDowngradeEnabled,
      target: savedTarget,
      failClosed: settings.failClosedOnRedisError,
    },
    canEdit,
  );
  const enabled = useMemo(() => models.filter((m) => isModelSelectableForRouting(m)), [models]);
  const modelNameById = useMemo(() => new Map(models.map((m) => [m.modelId, m.displayName])), [models]);
  const globalFailoverChain = useMemo(
    () => (settings.defaultFallbackModelIds ?? []).filter(Boolean),
    [settings.defaultFallbackModelIds],
  );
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
      await commitBudgetSafetySave({
        settings,
        org,
        draft,
        savedMode,
        savedTarget,
        onSaved,
        reloadTree,
        refresh,
      });
      return { title: 'Budget safety saved', description: 'Changes take effect within 15 seconds.' };
    }, 'Could not save budget safety');

  const targetName = savedTarget ? (modelNameById.get(savedTarget) ?? savedTarget) : '';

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
            <Chip tone={savedMode === 'shadow' ? 'warn' : 'good'}>
              {savedMode === 'shadow' ? 'Monitor only' : 'Enforce caps'}
            </Chip>
          )
        }
      />
      <SettingRow
        icon={ArrowRightLeft}
        title="Auto-downgrade"
        detail={`At ${from}%`}
        info="Routes users to a lower-cost economy model once any daily or monthly cap reaches the downgrade threshold. Customize per-model overrides and error failover under Models."
        control={
          canEdit ? (
            <ToggleSwitch
              id="toggle-auto-downgrade"
              testId="toggle-auto-downgrade"
              label="Enable automatic model downgrade"
              checked={draft.cheaper}
              onChange={chooseCheaper}
            />
          ) : settings.autoDowngradeEnabled ? (
            'On'
          ) : (
            'Off'
          )
        }
      >
        <div className="space-y-2.5">
          {canEdit && draft.cheaper ? (
            <div className="anim-fade">
              <label htmlFor="guardrails-downgrade-target" className="ledger-label">
                Global economy target
              </label>
              <select
                id="guardrails-downgrade-target"
                data-testid="guardrails-downgrade-target"
                value={draft.target}
                onChange={(e) => set({ target: e.target.value })}
                className="ledger-input max-w-md"
              >
                <option value="">Cheapest economy model (auto)</option>
                {draft.target && !enabled.some((m) => m.modelId === draft.target) ? (
                  <option value={draft.target}>{modelNameById.get(draft.target) ?? draft.target}</option>
                ) : null}
                {enabled.map((m) => (
                  <option key={m.modelId} value={m.modelId}>
                    {m.displayName} ({formatTierLabel(m.tier)})
                  </option>
                ))}
              </select>
            </div>
          ) : !canEdit ? (
            <p className="text-small text-mid">
              {targetName ? `Global target: ${targetName}` : 'Cheapest economy model (auto)'}
            </p>
          ) : null}

          <div
            data-testid="budget-safety-failover-summary"
            className="flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl border border-line bg-paper px-3 py-2 text-caption"
          >
            <span className="inline-flex items-center gap-1.5 font-medium text-mid">
              <Route className="size-3.5 text-muted" aria-hidden="true" />
              Global error failover:
            </span>
            {globalFailoverChain.length > 0 ? (
              <span className="inline-flex flex-wrap items-center gap-1">
                {globalFailoverChain.map((id, idx) => (
                  <Fragment key={id}>
                    {idx > 0 ? <ArrowRight className="size-3 text-muted" aria-hidden="true" /> : null}
                    <span className="rounded-md border border-line bg-card px-1.5 py-0.5 font-medium text-ink">
                      {modelNameById.get(id) ?? id}
                    </span>
                  </Fragment>
                ))}
              </span>
            ) : (
              <span className="text-muted">Not configured</span>
            )}
          </div>

          <p className="text-small">
            <Link
              to={{ page: 'models', view: 'routing' }}
              data-testid="budget-safety-manage-routing-link"
              className={linkClass}
            >
              Manage routing &amp; fallbacks →
            </Link>
          </p>
        </div>
      </SettingRow>
      <SettingRow
        icon={Lock}
        title="Fail-closed on budget outage"
        detail={draft.failClosed ? 'Block requests' : 'Allow requests'}
        info="When the live budget service cannot be reached, new requests are blocked so spend does not go uncounted."
        control={
          canEdit ? (
            <ToggleSwitch
              id="toggle-fail-closed"
              testId="toggle-fail-closed"
              label="Fail-closed during budget service outages"
              checked={draft.failClosed}
              onChange={chooseFailClosed}
            />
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
