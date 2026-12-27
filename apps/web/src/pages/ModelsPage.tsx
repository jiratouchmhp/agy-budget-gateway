import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { ModelAnalyticsView } from '../components/models/ModelAnalyticsView';
import { ModelCatalog } from '../components/models/ModelCatalog';
import { ModelEvaluationsView } from '../components/models/ModelEvaluationsView';
import { ModelGardenBrowser } from '../components/models/ModelGardenBrowser';
import { ModelRoutingView } from '../components/models/ModelRoutingView';
import { ProviderKeys } from '../components/models/ProviderKeys';
import { ViewTabs } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { PersonScopeBanner } from '../components/ui/PersonScopeBanner';
import { useScope } from '../components/ui/ScopeBar';
import { useRoute } from '../router';
import { activeView, allowedViews, resolveActiveView } from '../routes';
import { useSession } from '../session';

export function ModelsPage() {
  const { route, navigate } = useRoute();
  const { access, can, capabilities } = useSession();
  const scope = useScope();
  const modelGardenMaasOnly = capabilities.modelGardenMaasOnly !== false;
  const rawView = activeView(route) ?? 'catalog';
  const views = useMemo(
    () => allowedViews('models', { ...access, modelGardenMaasOnly }),
    [access, modelGardenMaasOnly],
  );
  const effectiveView = resolveActiveView(route, views, 'catalog');
  const [adding, setAdding] = useState<'model' | 'key' | 'eval' | null>(null);
  const [resolvedScopeName, setResolvedScopeName] = useState<string | null>(null);

  const handleResolvedScopeName = useCallback((name: string | null) => {
    setResolvedScopeName(name);
  }, []);

  useEffect(() => {
    if (scope?.scopeType !== 'user') {
      setResolvedScopeName(null);
    }
  }, [scope?.scopeType, scope?.scopeId]);

  useEffect(() => {
    if (rawView === 'credentials' && modelGardenMaasOnly) {
      navigate({ page: 'models' }, { replace: true });
    }
  }, [rawView, modelGardenMaasOnly, navigate]);

  const addButton = (id: string, label: string, onClick: () => void) => (
    <button
      type="button"
      id={id}
      data-testid={id}
      onClick={onClick}
      className="ledger-btn-primary"
    >
      <Plus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
      {label}
    </button>
  );

  const catalogActions = !can.canManageModelsAndVault
    ? null
    : modelGardenMaasOnly
      ? addButton('btn-onboard-model', 'Add model', () => navigate({ page: 'models', view: 'garden' }))
      : addButton('btn-onboard-model', 'Add model', () => setAdding('model'));

  return (
    <div className="space-y-[18px]" data-testid="models-page">
      <PageBar
        title="Models"
        scope={effectiveView === 'analytics' ? 'all' : 'none'}
        scopeLabel={effectiveView === 'analytics' ? (resolvedScopeName ?? undefined) : undefined}
        actions={
          effectiveView === 'catalog'
            ? catalogActions
            : effectiveView === 'evaluations' && can.canRunModelEvaluations
              ? addButton('btn-new-evaluation', 'New evaluation', () => setAdding('eval'))
              : effectiveView === 'credentials' && can.canManageModelsAndVault
                ? addButton('btn-add-external-credential', 'Add provider key', () => setAdding('key'))
                : null
        }
      />
      {effectiveView === 'analytics' ? <PersonScopeBanner personName={resolvedScopeName} /> : null}
      <ViewTabs page="models" views={views} active={effectiveView} />
      {effectiveView === 'routing' ? (
        <ModelRoutingView />
      ) : effectiveView === 'garden' ? (
        <ModelGardenBrowser />
      ) : effectiveView === 'analytics' ? (
        <ModelAnalyticsView onResolvedScopeName={handleResolvedScopeName} />
      ) : effectiveView === 'evaluations' ? (
        <ModelEvaluationsView
          launcherOpen={adding === 'eval'}
          onLauncherOpenChange={(open) => setAdding(open ? 'eval' : null)}
        />
      ) : effectiveView === 'credentials' ? (
        <ProviderKeys
          canManage={can.canManageModelsAndVault}
          vaultAllowed={capabilities.allowManagedVaultApiKeys}
          gcpProjectId={capabilities.gcpProjectId ?? null}
          addOpen={adding === 'key'}
          onAddOpenChange={(open) => setAdding(open ? 'key' : null)}
        />
      ) : (
        <ModelCatalog
          wizardOpen={adding === 'model'}
          onWizardOpenChange={(open) => setAdding(open ? 'model' : null)}
        />
      )}
    </div>
  );
}
