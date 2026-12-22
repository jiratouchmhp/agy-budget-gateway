import { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { ModelCatalog } from '../components/models/ModelCatalog';
import { ModelTest } from '../components/models/ModelTest';
import { ProviderCredentialsTab } from '../components/models/ProviderCredentialsTab';
import { PageHeader, ViewTabs } from '../components/ui/Page';
import { useRoute } from '../router';
import { activeView, allowedViews } from '../routes';
import { useSession } from '../session';

const VIEW_LEDE: Record<string, string> = {
  catalog: 'Which models people can use, what each costs, and what happens on error or low budget.',
  credentials: 'Connected providers and keys for models hosted outside Google Cloud.',
  test: 'Send a real request to check the answer, exact cost, budget rules, and prompt protection.',
};

export function ModelsPage() {
  const { route } = useRoute();
  const { access, can, capabilities } = useSession();

  const view = activeView(route) ?? 'catalog';
  const views = useMemo(() => allowedViews('models', access), [access]);

  const [addModelOpen, setAddModelOpen] = useState(false);
  const [addKeyOpen, setAddKeyOpen] = useState(false);

  const primaryAction =
    view === 'catalog' && can.canManageModelsAndVault ? (
      <button
        type="button"
        id="btn-onboard-model"
        data-testid="btn-onboard-model"
        onClick={() => setAddModelOpen(true)}
        className="ledger-btn-primary"
      >
        <Plus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        Add model
      </button>
    ) : view === 'credentials' && can.canManageModelsAndVault ? (
      <button
        type="button"
        id="btn-add-external-credential"
        data-testid="btn-add-external-credential"
        onClick={() => setAddKeyOpen(true)}
        className="ledger-btn-primary"
      >
        <Plus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        Add provider key
      </button>
    ) : null;

  return (
    <div className="space-y-6" data-testid="models-page">
      <PageHeader
        title="Models"
        lede={VIEW_LEDE[view] ?? VIEW_LEDE.catalog}
        actions={primaryAction}
      />
      <ViewTabs page="models" views={views} active={view} />

      {view === 'credentials' ? (
        <ProviderCredentialsTab
          canManageCredentials={can.canManageModelsAndVault}
          allowManagedVaultApiKeys={capabilities.allowManagedVaultApiKeys}
          gcpProjectId={capabilities.gcpProjectId ?? null}
          addDrawerOpen={addKeyOpen}
          onAddDrawerOpenChange={setAddKeyOpen}
        />
      ) : view === 'test' ? (
        <ModelTest />
      ) : (
        <ModelCatalog
          wizardOpen={addModelOpen}
          onWizardOpenChange={setAddModelOpen}
        />
      )}
    </div>
  );
}
