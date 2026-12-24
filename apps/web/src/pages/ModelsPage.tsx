import { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { ModelCatalog } from '../components/models/ModelCatalog';
import { ModelTest } from '../components/models/ModelTest';
import { ProviderKeys } from '../components/models/ProviderKeys';
import { ViewTabs } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { useRoute } from '../router';
import { activeView, allowedViews } from '../routes';
import { useSession } from '../session';

export function ModelsPage() {
  const { route } = useRoute();
  const { access, can, capabilities } = useSession();
  const view = activeView(route) ?? 'catalog';
  const views = useMemo(() => allowedViews('models', access), [access]);
  const [adding, setAdding] = useState<'model' | 'key' | null>(null);

  const action = (id: string, label: string, what: 'model' | 'key') => (
    <button type="button" id={id} data-testid={id} onClick={() => setAdding(what)} className="ledger-btn-primary">
      <Plus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
      {label}
    </button>
  );

  return (
    <div className="space-y-[18px]" data-testid="models-page">
      <PageBar
        title="Models"
        actions={
          !can.canManageModelsAndVault
            ? null
            : view === 'catalog'
              ? action('btn-onboard-model', 'Add model', 'model')
              : view === 'credentials'
                ? action('btn-add-external-credential', 'Add provider key', 'key')
                : null
        }
      />
      <ViewTabs page="models" views={views} active={view} />
      {view === 'credentials' ? (
        <ProviderKeys
          canManage={can.canManageModelsAndVault}
          vaultAllowed={capabilities.allowManagedVaultApiKeys}
          gcpProjectId={capabilities.gcpProjectId ?? null}
          addOpen={adding === 'key'}
          onAddOpenChange={(open) => setAdding(open ? 'key' : null)}
        />
      ) : view === 'test' ? (
        <ModelTest />
      ) : (
        <ModelCatalog wizardOpen={adding === 'model'} onWizardOpenChange={(open) => setAdding(open ? 'model' : null)} />
      )}
    </div>
  );
}
