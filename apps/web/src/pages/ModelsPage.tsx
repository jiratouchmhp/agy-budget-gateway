import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, Sparkles } from 'lucide-react';
import { ModelCatalog } from '../components/models/ModelCatalog';
import { ModelGardenBrowser } from '../components/models/ModelGardenBrowser';
import { ModelRoutingView } from '../components/models/ModelRoutingView';
import { ModelTest } from '../components/models/ModelTest';
import { ProviderKeys } from '../components/models/ProviderKeys';
import { ViewTabs } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { PersonScopeBanner } from '../components/ui/PersonScopeBanner';
import { useScope } from '../components/ui/ScopeBar';
import { Link, useRoute } from '../router';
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
  const [adding, setAdding] = useState<'model' | 'key' | null>(null);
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

  const action = (id: string, label: string, what: 'model' | 'key', primary = true) => (
    <button
      type="button"
      id={id}
      data-testid={id}
      onClick={() => setAdding(what)}
      className={primary ? 'ledger-btn-primary' : 'ledger-btn-secondary'}
    >
      <Plus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
      {label}
    </button>
  );

  const catalogActions = !can.canManageModelsAndVault ? null : modelGardenMaasOnly ? (
    <>
      {action('btn-onboard-model', 'Add model', 'model', false)}
      <Link
        to={{ page: 'models', view: 'garden' }}
        id="btn-browse-model-garden"
        data-testid="btn-browse-model-garden"
        className="ledger-btn-primary"
      >
        <Sparkles className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        Browse Model Garden
      </Link>
    </>
  ) : (
    <>
      <Link
        to={{ page: 'models', view: 'garden' }}
        id="btn-browse-model-garden"
        data-testid="btn-browse-model-garden"
        className="ledger-btn-secondary"
      >
        <Sparkles className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        Browse Model Garden
      </Link>
      {action('btn-onboard-model', 'Add model', 'model', true)}
    </>
  );

  return (
    <div className="space-y-[18px]" data-testid="models-page">
      <PageBar
        title="Models"
        scope={effectiveView === 'catalog' ? 'all' : 'none'}
        scopeLabel={resolvedScopeName ?? undefined}
        actions={
          effectiveView === 'catalog'
            ? catalogActions
            : effectiveView === 'credentials' && can.canManageModelsAndVault
              ? action('btn-add-external-credential', 'Add provider key', 'key', true)
              : null
        }
      />
      {effectiveView === 'catalog' ? <PersonScopeBanner personName={resolvedScopeName} /> : null}
      <ViewTabs page="models" views={views} active={effectiveView} />
      {effectiveView === 'routing' ? (
        <ModelRoutingView />
      ) : effectiveView === 'garden' ? (
        <ModelGardenBrowser />
      ) : effectiveView === 'credentials' ? (
        <ProviderKeys
          canManage={can.canManageModelsAndVault}
          vaultAllowed={capabilities.allowManagedVaultApiKeys}
          gcpProjectId={capabilities.gcpProjectId ?? null}
          addOpen={adding === 'key'}
          onAddOpenChange={(open) => setAdding(open ? 'key' : null)}
        />
      ) : effectiveView === 'test' ? (
        <ModelTest />
      ) : (
        <ModelCatalog
          wizardOpen={adding === 'model'}
          onWizardOpenChange={(open) => setAdding(open ? 'model' : null)}
          onResolvedScopeName={handleResolvedScopeName}
        />
      )}
    </div>
  );
}
