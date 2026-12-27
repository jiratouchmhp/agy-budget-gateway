import { Fragment, useMemo } from 'react';
import {
  type BudgetEnforcementMode,
  type ModelCatalogEntry,
  type OpsSettings,
  type OrgNode,
} from '@agy/shared';
import { ArrowRight, ArrowRightLeft, Layers, Lock, OctagonX, Route, Wallet } from 'lucide-react';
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

export interface BudgetSafetyDraft {
  mode: BudgetEnforcementMode;
  failClosed: boolean;
  /** Optional org-level default max concurrent requests per user (null uses gateway default 12). */
  maxParallelRequests?: number | null;
  /** Optional legacy fields accepted by programmatic callers; editable UI lives in Models -> Routing & fallbacks. */
  cheaper?: boolean;
  target?: string;
}

const DEFAULT_MAX_PARALLEL = 12;

/**
 * Executes the live save sequence for `BudgetSafetyCard`:
 * - Saves `failClosedOnRedisError` (and optional downgrade fields if explicitly passed)
 *   to org ops settings (never mutating `org.policy.downgradeMap`).
 * - Updates `org` policy ONLY when `enforcementMode` changed.
 */
export async function commitBudgetSafetySave(params: {
  settings: OpsSettings;
  org: OrgNode | null;
  draft: BudgetSafetyDraft;
  savedMode: BudgetEnforcementMode;
  savedTarget?: string;
  onSaved: (next: OpsSettings) => void;
  reloadTree: () => Promise<void>;
  refresh: () => Promise<void>;
}): Promise<{ settingsUpdated: boolean; orgPolicyUpdated: boolean }> {
  const { settings, org, draft, savedMode, onSaved, reloadTree, refresh } = params;
  const savedTarget = params.savedTarget ?? (settings.defaultDowngradeModelId ?? '');
  const nextCheaper = draft.cheaper ?? settings.autoDowngradeEnabled;
  const nextTarget = draft.target ?? savedTarget;
  let settingsUpdated = false;
  let orgPolicyUpdated = false;

  if (
    nextCheaper !== settings.autoDowngradeEnabled ||
    nextTarget !== savedTarget ||
    draft.failClosed !== settings.failClosedOnRedisError
  ) {
    onSaved(
      await saveSettings(settings, {
        autoDowngradeEnabled: nextCheaper,
        defaultDowngradeModelId: nextTarget || null,
        failClosedOnRedisError: draft.failClosed,
      }),
    );
    settingsUpdated = true;
  }

  const savedParallel = org?.policy.maxParallelRequests ?? null;
  const parallelChanged =
    draft.maxParallelRequests !== undefined && draft.maxParallelRequests !== savedParallel;

  if (org && (draft.mode !== savedMode || parallelChanged)) {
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
      maxParallelRequests:
        draft.maxParallelRequests !== undefined ? draft.maxParallelRequests : p.maxParallelRequests,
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
  const savedParallelText =
    typeof org?.policy.maxParallelRequests === 'number' && org.policy.maxParallelRequests > 0
      ? String(org.policy.maxParallelRequests)
      : '';
  const { draft, dirty, set, discard } = useDraft<{
    mode: BudgetEnforcementMode;
    failClosed: boolean;
    maxParallelText: string;
  }>(
    {
      mode: savedMode,
      failClosed: settings.failClosedOnRedisError,
      maxParallelText: savedParallelText,
    },
    canEdit,
  );
  const parsedParallel = useMemo(() => {
    const trimmed = draft.maxParallelText.trim();
    if (trimmed === '') return { valid: true as const, value: null as number | null };
    const n = Math.round(Number(trimmed));
    if (!Number.isFinite(n) || n < 1 || n > 1000) {
      return { valid: false as const, value: null as number | null };
    }
    return { valid: true as const, value: n };
  }, [draft.maxParallelText]);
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

  const save = () =>
    void run(async () => {
      if (!parsedParallel.valid) {
        throw new Error('Max parallel requests per user must be between 1 and 1,000, or blank for the default (12).');
      }
      await commitBudgetSafetySave({
        settings,
        org,
        draft: {
          mode: draft.mode,
          failClosed: draft.failClosed,
          maxParallelRequests: parsedParallel.value,
        },
        savedMode,
        savedTarget,
        onSaved,
        reloadTree,
        refresh,
      });
      return { title: 'Budget enforcement saved', description: 'Changes take effect within 15 seconds.' };
    }, 'Could not save budget enforcement');

  const targetName = savedTarget ? (modelNameById.get(savedTarget) ?? savedTarget) : '';

  return (
    <Card
      span={6}
      wide
      icon={Wallet}
      title="Budget enforcement"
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

      <SettingRow
        icon={Layers}
        title="Max parallel requests per user"
        detail={
          parsedParallel.value !== null
            ? `${parsedParallel.value} simultaneous`
            : `Default (${DEFAULT_MAX_PARALLEL})`
        }
        info="Limits how many model requests one person can run at the same time before brief rate-limiting kicks in. Default is 12."
        control={
          canEdit ? (
            <input
              id="budget-safety-max-parallel"
              data-testid="budget-safety-max-parallel"
              aria-label="Max parallel requests per user"
              type="number"
              min="1"
              max="1000"
              step="1"
              placeholder={String(DEFAULT_MAX_PARALLEL)}
              value={draft.maxParallelText}
              onChange={(e) => set({ maxParallelText: e.target.value })}
              className="ledger-input w-[96px] font-mono-tabular"
            />
          ) : (
            <span className="font-mono-tabular text-small text-ink">
              {org?.policy.maxParallelRequests ?? DEFAULT_MAX_PARALLEL}
            </span>
          )
        }
      />

      <SettingRow
        icon={ArrowRightLeft}
        title="Auto-downgrade & fallbacks"
        detail={`At ${from}% cap`}
        info="Model downgrade targets and error failover chains are configured in Models → Routing & fallbacks."
        control={
          <Chip tone={settings.autoDowngradeEnabled ? 'good' : 'plain'} data-testid="budget-safety-downgrade-chip">
            {settings.autoDowngradeEnabled ? 'On' : 'Off'}
          </Chip>
        }
      >
        <div className="space-y-2">
          <div
            data-testid="budget-safety-downgrade-summary"
            className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-mid"
          >
            <span>Economy target:</span>
            <span className="rounded-md border border-line bg-paper px-1.5 py-0.5 font-medium text-ink">
              {settings.autoDowngradeEnabled
                ? targetName || 'Cheapest economy model (auto)'
                : 'Disabled'}
            </span>
          </div>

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
              Manage in Models → Routing &amp; fallbacks
            </Link>
          </p>
        </div>
      </SettingRow>

      <SaveBar dirty={canEdit && dirty} saving={saving} label="Save budget enforcement" onSave={save} onDiscard={discard} />
      {dialog}
    </Card>
  );
}
