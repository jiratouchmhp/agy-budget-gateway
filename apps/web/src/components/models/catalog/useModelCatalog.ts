import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ModelCatalogEntry, ModelOnboardingReadinessResponse, ModelUsageRow } from '@agy/shared';
import {
  ApiError,
  deleteModel,
  getModelOnboardingReadiness,
  getModels,
  promoteModelLifecycle,
  syncModelToGateway,
  updateModel,
} from '../../../api/client';
import { useSession } from '../../../session';
import { pluralize } from '../../../utils/format';
import { fetchUsageAnalyticsWithPeriod, periodQueryParams } from '../../costs/costsUtils';
import { useToast } from '../../ToastProvider';
import type { SelectedPeriod, SelectedScope } from '../../ui/ScopeBar';
import type { ModelWizardTeamOption } from '../ModelOnboardingWizard';
import { lifecycleOf, needsVerificationBeforeEnable } from './modelText';

export interface ModelUsage {
  spendUsd: number;
  requests: number;
  totalTokens: number;
  effectiveUsdPer1mTokens: number | null;
  spendPct: number;
  requestPct: number;
  cachePct: number | null;
  /** What each kind of token cost. */
  costs: { input: number; cached: number; output: number; thinking: number };
}
export type UsageByModel = ReadonlyMap<string, ModelUsage>;

export interface DowngradeConflict {
  action: 'disable' | 'delete';
  model: ModelCatalogEntry;
  message: string;
}

export interface UseModelCatalogOptions {
  /** Skip calling `getModelOnboardingReadiness()` on views that never display onboarding checks. */
  skipReadiness?: boolean;
}

/** The models, how much each was used in the selected scope/period, and everything that can be done with one. */
export function useModelCatalog(
  onNeedsCheck: (modelId: string) => void,
  scope?: SelectedScope | null,
  period?: SelectedPeriod | null,
  onResolvedScopeName?: (name: string | null) => void,
  options?: UseModelCatalogOptions,
) {
  const { can, access, role, tree, treeError } = useSession();
  const { pushToast } = useToast();
  const canManage = can.canManageModelsAndVault;
  const skipReadiness = options?.skipReadiness === true;
  const canViewReadiness = !skipReadiness && (canManage || access.role === 'bu_admin');
  const canViewAnalytics = can.canViewOrgAndFinops && role !== 'developer';

  const [models, setModels] = useState<ModelCatalogEntry[] | null>(null);
  const [readiness, setReadiness] = useState<ModelOnboardingReadinessResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [usageRows, setUsageRows] = useState<ModelUsageRow[] | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const usageAbortRef = useRef<AbortController | null>(null);

  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  /** A model that others switch to on a low budget cannot simply be turned off or deleted. */
  const [inUse, setInUse] = useState<DowngradeConflict | null>(null);

  const reload = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      const [list, checks] = await Promise.all([
        getModels(),
        canViewReadiness ? getModelOnboardingReadiness().catch(() => null) : null,
      ]);
      setModels(list);
      if (checks) setReadiness(checks);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Please try again.');
    } finally {
      setRefreshing(false);
    }
  }, [canViewReadiness]);

  const scopeType = scope?.scopeType;
  const scopeId = scope?.scopeId;
  const range = period?.range;
  const month = period?.month ?? null;
  const from = period?.from ?? null;
  const to = period?.to ?? null;
  const isCustomRange = period?.isCustomRange ?? false;
  const periodLabel = period?.label ?? 'This month';

  const loadUsage = useCallback(async () => {
    if (!canViewAnalytics) {
      setUsageRows([]);
      setUsageError(null);
      return;
    }
    if (scope === null && !treeError) return;
    if (scope === null && (role === 'bu_admin' || role === 'team_manager')) return;

    usageAbortRef.current?.abort();
    const controller = new AbortController();
    usageAbortRef.current = controller;
    setUsageError(null);

    try {
      const periodParams = range
        ? periodQueryParams({ range, month, from, to, isCustomRange, label: periodLabel })
        : { range: 'mtd' as const };
      const res = await fetchUsageAnalyticsWithPeriod(
        {
          ...(scopeType && scopeId ? { scopeType, scopeId } : {}),
          ...periodParams,
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      setUsageRows(res.byModel ?? []);
      if (scopeType === 'user' && res.scope?.scopeName) {
        onResolvedScopeName?.(res.scope.scopeName);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setUsageError(err instanceof Error ? err.message : 'Please try again.');
    }
  }, [
    canViewAnalytics,
    scope,
    scopeType,
    scopeId,
    treeError,
    role,
    range,
    month,
    from,
    to,
    isCustomRange,
    periodLabel,
    onResolvedScopeName,
  ]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    void loadUsage();
    return () => {
      usageAbortRef.current?.abort();
    };
  }, [loadUsage]);

  const teams = useMemo<ModelWizardTeamOption[]>(
    () =>
      (tree?.organizations ?? []).flatMap((org) =>
        org.businessUnits.flatMap((bu) =>
          bu.teams.map((t) => ({ teamId: t.teamId, name: t.name, buId: bu.buId, buName: bu.name, active: t.active })),
        ),
      ),
    [tree],
  );
  const teamNames = useMemo(() => new Map(teams.map((t) => [t.teamId, t.name])), [teams]);
  const names = useMemo(() => new Map((models ?? []).map((m) => [m.modelId, m.displayName])), [models]);

  const usage = useMemo<UsageByModel | null>(() => {
    if (!usageRows) return null;
    const spend = usageRows.reduce((sum, r) => sum + r.totalUsd, 0);
    const requests = usageRows.reduce((sum, r) => sum + r.requestCount, 0);
    return new Map(
      usageRows.map((r) => [
        r.modelId,
        {
          spendUsd: r.totalUsd,
          requests: r.requestCount,
          totalTokens: r.totalTokens,
          effectiveUsdPer1mTokens: r.totalTokens > 0 ? (r.totalUsd / r.totalTokens) * 1_000_000 : null,
          spendPct: spend > 0 ? (100 * r.totalUsd) / spend : 0,
          requestPct: requests > 0 ? (100 * r.requestCount) / requests : 0,
          cachePct: r.totalInputTokens > 0 ? (100 * r.cachedInputTokens) / r.totalInputTokens : null,
          costs: { input: r.inputCostUsd, cached: r.cachedInputCostUsd, output: r.outputCostUsd, thinking: r.thinkingCostUsd },
        },
      ]),
    );
  }, [usageRows]);

  const drifted = useMemo(
    () => (models ?? []).filter((m) => m.enabled && m.routeSyncStatus === 'drift_missing_in_gateway'),
    [models],
  );

  async function switchModel(m: ModelCatalogEntry, force = false) {
    if (!canManage) return;
    const turningOn = !m.enabled || lifecycleOf(m) === 'draft';
    if (turningOn && needsVerificationBeforeEnable(m)) {
      onNeedsCheck(m.modelId);
      pushToast({
        variant: 'info',
        title: `${m.displayName} must pass its connection check first`,
        description:
          m.lastLiveTestStatus === 'failed'
            ? 'The latest check failed. Review connection settings and pass a live check before turning it on.'
            : m.routeSyncStatus === 'drift_missing_in_gateway'
              ? 'This model is missing from the gateway. Verify and save in the drawer to restore it.'
              : 'Run the live connection check in the drawer before turning this model on.',
      });
      return;
    }
    setSwitchingId(m.modelId);
    setInUse(null);
    try {
      await updateModel(m.modelId, { enabled: !m.enabled }, force ? { force: true } : undefined);
      pushToast({
        variant: 'success',
        title: `${m.displayName} ${m.enabled ? 'disabled' : 'enabled'}`,
        description: 'Gateway routing updates within 15 seconds.',
      });
      await reload();
    } catch (err) {
      if (!force && err instanceof ApiError && err.status === 409 && err.code === 'DOWNGRADE_TARGET_IN_USE') {
        setInUse({ action: 'disable', model: m, message: err.message });
      } else {
        pushToast({
          variant: 'error',
          title: 'Could not update model',
          description: err instanceof Error ? err.message : 'Please try again.',
        });
      }
    } finally {
      setSwitchingId(null);
    }
  }

  async function sync(m: ModelCatalogEntry) {
    if (!canManage) return;
    setSyncingId(m.modelId);
    try {
      await syncModelToGateway(m.modelId);
      pushToast({ variant: 'success', title: `Synced ${m.displayName} to gateway` });
      await reload();
    } catch (err) {
      const needsKey = err instanceof ApiError && err.code === 'API_KEY_REQUIRED_FOR_SYNC';
      pushToast({
        variant: needsKey ? 'warning' : 'error',
        title: needsKey ? 'Provider key required' : 'Could not sync model to gateway',
        description: needsKey
          ? 'Open the model drawer or provider keys to supply or rotate the key.'
          : err instanceof Error
            ? err.message
            : 'Please try again.',
      });
    } finally {
      setSyncingId(null);
    }
  }

  async function syncAll() {
    if (!canManage || drifted.length === 0) return;
    setSyncingAll(true);
    let sent = 0;
    for (const m of drifted) {
      try {
        await syncModelToGateway(m.modelId);
        sent += 1;
      } catch {
        // Counted below.
      }
    }
    setSyncingAll(false);
    const failed = drifted.length - sent;
    pushToast({
      variant: failed === 0 ? 'success' : 'warning',
      title: failed === 0 ? `Synced ${pluralize(sent, 'model')} to gateway` : `Synced ${sent} of ${drifted.length} models (${failed} failed)`,
    });
    await reload();
  }

  async function promote(m: ModelCatalogEntry) {
    if (!canManage) return;
    if (needsVerificationBeforeEnable(m)) {
      onNeedsCheck(m.modelId);
      pushToast({
        variant: 'info',
        title: `${m.displayName} needs a passing check before promoting`,
        description: 'Open the drawer to verify connection health first.',
      });
      return;
    }
    setPromotingId(m.modelId);
    try {
      await promoteModelLifecycle(m.modelId, { lifecycleStatus: 'active' });
      pushToast({ variant: 'success', title: `${m.displayName} promoted to all users` });
      await reload();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not promote model to all users',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setPromotingId(null);
    }
  }

  /** True when the model is gone. */
  async function remove(m: ModelCatalogEntry, force = false): Promise<boolean> {
    if (!canManage) return false;
    setDeleting(true);
    try {
      await deleteModel(m.modelId, force ? { force: true } : undefined);
      setInUse(null);
      pushToast({ variant: 'info', title: `Deleted ${m.displayName}` });
      void reload();
      return true;
    } catch (err) {
      if (!force && err instanceof ApiError && err.status === 409 && err.code === 'DOWNGRADE_TARGET_IN_USE') {
        setInUse({ action: 'delete', model: m, message: err.message });
        return false;
      }
      pushToast({
        variant: 'error',
        title: 'Could not delete the model',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
      return false;
    } finally {
      setDeleting(false);
    }
  }

  return {
    canManage,
    canOpenTest: can.canUseGatewaySimulator && access.canTestModels,
    models,
    error,
    readiness,
    refreshing,
    reload,
    usage,
    usageError,
    loadUsage,
    teams,
    teamNames,
    names,
    drifted,
    switchModel,
    switchingId,
    inUse,
    dismissInUse: () => setInUse(null),
    sync,
    syncingId,
    syncAll,
    syncingAll,
    promote,
    promotingId,
    remove,
    deleting,
  };
}

export type ModelCatalogState = ReturnType<typeof useModelCatalog>;
