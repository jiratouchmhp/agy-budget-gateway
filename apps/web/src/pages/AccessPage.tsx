import { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { AccessDevicesView } from '../components/access/AccessDevicesView';
import { AccessKeysView } from '../components/access/AccessKeysView';
import { AccessReviewsView } from '../components/access/AccessReviewsView';
import { AccessRolesView } from '../components/access/AccessRolesView';
import { AccessSignInView } from '../components/access/AccessSignInView';
import { AccessTokensView } from '../components/access/AccessTokensView';
import { AccessWorkloadsView } from '../components/access/AccessWorkloadsView';
import { consumeSsoTestResultFromBrowser, type SsoTestBannerResult } from '../components/access/signInData';
import { PageBar } from '../components/ui/PageBar';
import { ViewTabs } from '../components/ui/Page';
import { useRoute } from '../router';
import { allowedViews, resolveActiveView } from '../routes';
import { useSession } from '../session';

export function AccessPage() {
  const { route } = useRoute();
  const { access, can, role } = useSession();
  const views = useMemo(() => allowedViews('access', access), [access]);
  const view = resolveActiveView(route, views, 'roles');
  const isAdmin = !role || role === 'org_admin' || role === 'bu_admin';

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
    workloads: { id: 'btn-create-workload-identity', label: 'Add workload', onClick: form('workloads').onOpen, allowed: isAdmin },
    tokens: { id: 'btn-mint-admin-token', label: 'Create API token', onClick: form('tokens').onOpen, allowed: isAdmin },
    reviews: { id: 'btn-launch-access-review', label: 'Start access review', onClick: form('reviews').onOpen, allowed: isAdmin },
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

      {view === 'roles' ? (
        <AccessRolesView />
      ) : view === 'devices' ? (
        <AccessDevicesView />
      ) : view === 'keys' ? (
        <AccessKeysView />
      ) : view === 'workloads' ? (
        <AccessWorkloadsView {...form('workloads')} />
      ) : view === 'tokens' ? (
        <AccessTokensView {...form('tokens')} />
      ) : view === 'reviews' ? (
        <AccessReviewsView {...form('reviews')} />
      ) : view === 'sources' ? (
        <AccessSignInView
          connectWizardRequestNonce={connectRequest}
          ssoTestBanner={ssoTestBanner}
          onDismissSsoTestBanner={() => setSsoTestBanner(null)}
        />
      ) : null}
    </div>
  );
}
