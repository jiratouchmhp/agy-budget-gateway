import { Suspense, lazy, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { AccessRolesView } from '../components/access/AccessRolesView';
import { consumeSsoTestResultFromBrowser, type SsoTestBannerResult } from '../components/access/signInData';
import { PageErrorBoundary } from '../components/PageState';
import { PageBar } from '../components/ui/PageBar';
import { LoadError, Skeleton, ViewTabs } from '../components/ui/Page';
import { useRoute } from '../router';
import { allowedViews, resolveActiveView } from '../routes';
import { hasAdminRole, useSession } from '../session';

const AccessDevicesView = lazy(() =>
  import('../components/access/AccessDevicesView').then((m) => ({ default: m.AccessDevicesView })),
);
const AccessAutomationView = lazy(() =>
  import('../components/access/AccessAutomationView').then((m) => ({
    default: m.AccessAutomationView,
  })),
);
const AccessReviewsView = lazy(() =>
  import('../components/access/AccessReviewsView').then((m) => ({ default: m.AccessReviewsView })),
);
const AccessSignInView = lazy(() =>
  import('../components/access/AccessSignInView').then((m) => ({ default: m.AccessSignInView })),
);

function AccessTabFallback() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading tab">
      <Skeleton className="h-28 w-full rounded-2xl" />
      <Skeleton className="h-64 w-full rounded-2xl" />
    </div>
  );
}

export function AccessPage() {
  const { route } = useRoute();
  const { access, can, capabilities, role, tree, treeError, reloadTree } = useSession();
  const views = useMemo(() => allowedViews('access', access), [access]);
  const view = resolveActiveView(route, views, 'roles');
  const isAdmin = hasAdminRole(role, capabilities.authMode);

  const [ssoTestBanner, setSsoTestBanner] = useState<SsoTestBannerResult | null>(() =>
    consumeSsoTestResultFromBrowser(),
  );
  const [connectRequest, setConnectRequest] = useState(0);
  /** The tab whose "add" form is open. */
  const [adding, setAdding] = useState<string | null>(null);
  const form = (id: string) => ({ open: adding === id, onOpen: () => setAdding(id), onClose: () => setAdding(null) });

  const add: Record<string, { id: string; label: string; onClick: () => void; allowed: boolean }> = {
    sources: {
      id: 'btn-hero-connect-idp',
      label: 'Connect identity provider',
      onClick: () => setConnectRequest((n) => n + 1),
      allowed: can.canManageIdentityAndSync,
    },
    automation: {
      id: 'btn-create-workload-identity',
      label: 'Add workload',
      onClick: form('automation').onOpen,
      allowed: isAdmin,
    },
    reviews: {
      id: 'btn-launch-access-review',
      label: 'Start access review',
      onClick: form('reviews').onOpen,
      allowed: isAdmin,
    },
  };
  const action = add[view];

  return (
    <div className="space-y-[18px]" data-testid="access-page">
      <PageBar
        title="Identity and access"
        actions={
          action?.allowed ? (
            <button type="button" id={action.id} data-testid={action.id} onClick={action.onClick} className="ledger-btn-primary">
              <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
              {action.label}
            </button>
          ) : null
        }
      />
      <ViewTabs page="access" views={views} active={view} />
      {treeError && !tree ? (
        <LoadError
          what="Organization units"
          detail={treeError}
          onRetry={() => void reloadTree()}
        />
      ) : null}

      {view === 'roles' ? (
        <AccessRolesView />
      ) : (
        <PageErrorBoundary resetKey={view} title="Could not load this tab">
          <Suspense fallback={<AccessTabFallback />}>
            {view === 'devices' ? (
              <AccessDevicesView />
            ) : view === 'automation' ? (
              <AccessAutomationView {...form('automation')} />
            ) : view === 'reviews' ? (
              <AccessReviewsView {...form('reviews')} />
            ) : view === 'sources' ? (
              <AccessSignInView
                connectWizardRequestNonce={connectRequest}
                ssoTestBanner={ssoTestBanner}
                onDismissSsoTestBanner={() => setSsoTestBanner(null)}
              />
            ) : null}
          </Suspense>
        </PageErrorBoundary>
      )}
    </div>
  );
}
