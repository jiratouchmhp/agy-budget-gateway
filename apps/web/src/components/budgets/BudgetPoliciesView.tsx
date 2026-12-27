import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import type { BudgetLimitsResponse, ModelCatalogEntry, OpsSettings, OrgNode } from '@agy/shared';
import { getBudgetLimits } from '../../api/budgetLimits';
import { getModels, getOpsSettings } from '../../api/client';
import { useSession } from '../../session';
import { ApprovalsCard } from '../guardrails/ApprovalsCard';
import { BudgetLimitsCard } from '../guardrails/BudgetLimitsCard';
import { BudgetSafetyCard } from '../guardrails/BudgetSafetyCard';
import { GuardrailEfficacyCard } from '../guardrails/GuardrailEfficacyCard';
import { SpendAlertsCard } from '../guardrails/SmallCards';
import { ReadOnlyNotice } from '../settings/SettingsShared';
import { Grid } from '../ui/Card';
import { LoadError, Skeleton } from '../ui/Page';

const messageOf = (err: unknown) => (err instanceof Error ? err.message : 'Please try again.');

export interface BudgetPoliciesViewProps {
  org: OrgNode | null;
  onChanged: () => void;
}

/** Organization-wide budget thresholds, enforcement mode, top-up approvals, and spend anomaly alerts. */
export function BudgetPoliciesView({ org, onChanged }: BudgetPoliciesViewProps) {
  const { can, capabilities, role, reloadTree } = useSession();
  const canEdit =
    can.canManageSettingsAndGuardrails || (!role && capabilities.authMode === 'dev_open');
  const canViewPolicies =
    can.canManageSettingsAndGuardrails ||
    can.canViewSettingsReadOnly ||
    (!role && capabilities.authMode === 'dev_open');
  const canBacktest =
    role !== 'developer' &&
    (can.canViewOrgAndFinops || (!role && capabilities.authMode === 'dev_open'));

  const [settings, setSettings] = useState<OpsSettings | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [limits, setLimits] = useState<BudgetLimitsResponse | null>(null);
  const [limitsError, setLimitsError] = useState<string | null>(null);
  const [efficacyRefreshKey, setEfficacyRefreshKey] = useState(0);

  const loadSettings = useCallback(async () => {
    if (!canViewPolicies) return;
    setError(null);
    try {
      const [s, m] = await Promise.all([getOpsSettings(), getModels().catch(() => [])]);
      setSettings(s);
      setModels(m);
    } catch (err) {
      setError(messageOf(err));
    }
  }, [canViewPolicies]);

  const loadLimits = useCallback(async () => {
    if (!canViewPolicies) return;
    setLimitsError(null);
    try {
      setLimits(await getBudgetLimits());
    } catch (err) {
      setLimitsError(messageOf(err));
    }
  }, [canViewPolicies]);

  useEffect(() => {
    void loadSettings();
    void loadLimits();
  }, [loadSettings, loadLimits]);

  const card = settings ? { settings, canEdit, onSaved: setSettings, onStale: loadSettings } : null;

  return (
    <div className="space-y-[18px]" data-testid="budget-policies-view">
      {!canEdit ? (
        <ReadOnlyNotice message="Read-only view. Organization admins can edit budget thresholds, enforcement mode, and approval rules." />
      ) : null}

      <Grid>
        <BudgetLimitsCard
          data={limits}
          error={limitsError}
          onRetry={() => void loadLimits()}
          onSaved={async (next) => {
            setLimits(next);
            setEfficacyRefreshKey((k) => k + 1);
            await reloadTree();
            onChanged();
          }}
          canEdit={canEdit}
          canBacktest={canBacktest}
          watchOnly={org?.policy.enforcementMode === 'shadow'}
          cheaperOn={settings?.autoDowngradeEnabled ?? true}
        />

        {card ? (
          <>
            <BudgetSafetyCard {...card} org={org} models={models} />
            <ApprovalsCard {...card} />
            <SpendAlertsCard {...card} span={12} />
          </>
        ) : error ? (
          <div data-span={12} style={{ '--span': 12 } as CSSProperties}>
            <LoadError what="Budget policies" detail={error} onRetry={() => void loadSettings()} />
          </div>
        ) : (
          <>
            <Skeleton className="h-[320px] rounded-2xl [--span:6]" />
            <Skeleton className="h-[320px] rounded-2xl [--span:6]" />
            <Skeleton className="h-[190px] rounded-2xl [--span:12]" />
          </>
        )}

        <GuardrailEfficacyCard
          mode="budget"
          protectionOff={settings?.modelArmorMode === 'disabled'}
          refreshKey={efficacyRefreshKey}
        />
      </Grid>
    </div>
  );
}
