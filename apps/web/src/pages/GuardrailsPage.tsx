import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import type { BudgetLimitsResponse, ModelCatalogEntry, OpsSettings } from '@agy/shared';
import { getBudgetLimits } from '../api/budgetLimits';
import { getModels, getOpsSettings } from '../api/client';
import { ApprovalsCard } from '../components/guardrails/ApprovalsCard';
import { BudgetLimitsCard } from '../components/guardrails/BudgetLimitsCard';
import { BudgetSafetyCard } from '../components/guardrails/BudgetSafetyCard';
import { FindingsCard } from '../components/guardrails/FindingsCard';
import { ProtectionCard } from '../components/guardrails/ProtectionCard';
import { KeyPolicyCard, SpendAlertsCard } from '../components/guardrails/SmallCards';
import { ReadOnlyNotice } from '../components/settings/SettingsShared';
import { Grid } from '../components/ui/Card';
import { LoadError, Skeleton } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { useSession } from '../session';

const messageOf = (err: unknown) => (err instanceof Error ? err.message : 'Please try again.');

export function GuardrailsPage() {
  const { can, capabilities, tree, reloadTree } = useSession();
  const canEdit = can.canManageSettingsAndGuardrails || capabilities.authMode === 'dev_open';
  const modelGardenMaasOnly = capabilities.modelGardenMaasOnly !== false;
  const org = tree?.organizations[0] ?? null;

  const [settings, setSettings] = useState<OpsSettings | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [limits, setLimits] = useState<BudgetLimitsResponse | null>(null);
  const [limitsError, setLimitsError] = useState<string | null>(null);

  const loadSettings = useCallback(async () => {
    setError(null);
    try {
      const [s, m] = await Promise.all([getOpsSettings(), getModels().catch(() => [])]);
      setSettings(s);
      setModels(m);
    } catch (err) {
      setError(messageOf(err));
    }
  }, []);
  const loadLimits = useCallback(async () => {
    setLimitsError(null);
    try {
      setLimits(await getBudgetLimits());
    } catch (err) {
      setLimitsError(messageOf(err));
    }
  }, []);
  useEffect(() => {
    void loadSettings();
    void loadLimits();
  }, [loadSettings, loadLimits]);

  const card = settings ? { settings, canEdit, onSaved: setSettings, onStale: loadSettings } : null;

  return (
    <div className="space-y-[18px]" data-testid="guardrails-page">
      <PageBar title="Guardrails" />
      {!canEdit ? <ReadOnlyNotice /> : null}
      <Grid>
        <BudgetLimitsCard
          data={limits}
          error={limitsError}
          onRetry={() => void loadLimits()}
          onSaved={async (next) => {
            setLimits(next);
            await reloadTree();
          }}
          canEdit={canEdit}
          watchOnly={org?.policy.enforcementMode === 'shadow'}
          cheaperOn={settings?.autoDowngradeEnabled ?? true}
        />
        {can.canViewSocPromptAudit ? <FindingsCard protectionOff={settings?.modelArmorMode === 'disabled'} /> : null}
        {card ? (
          <>
            <ProtectionCard {...card} />
            <BudgetSafetyCard {...card} org={org} models={models} />
            <ApprovalsCard {...card} />
            <SpendAlertsCard {...card} />
            {!modelGardenMaasOnly ? <KeyPolicyCard {...card} /> : null}
          </>
        ) : error ? (
          <div data-span={4} style={{ '--span': 4 } as CSSProperties}>
            <LoadError what="Guardrails" detail={error} onRetry={() => void loadSettings()} />
          </div>
        ) : (
          <>
            <Skeleton className="h-[372px] rounded-2xl [--span:4]" />
            <Skeleton className="h-[330px] rounded-2xl [--span:6]" />
            <Skeleton className="h-[330px] rounded-2xl [--span:6]" />
          </>
        )}
      </Grid>
    </div>
  );
}
