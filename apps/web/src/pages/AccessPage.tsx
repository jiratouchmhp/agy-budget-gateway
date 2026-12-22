import { useMemo, useState } from 'react';
import { AccessDevicesView } from '../components/access/AccessDevicesView';
import { AccessKeysView } from '../components/access/AccessKeysView';
import { AccessReviewsView } from '../components/access/AccessReviewsView';
import { AccessRolesView } from '../components/access/AccessRolesView';
import { AccessSignInView } from '../components/access/AccessSignInView';
import { AccessTokensView } from '../components/access/AccessTokensView';
import { AccessWorkloadsView } from '../components/access/AccessWorkloadsView';
import { PageHeader, ViewTabs } from '../components/ui/Page';
import { useRoute } from '../router';
import { activeView, allowedViews } from '../routes';
import { useSession } from '../session';

export function AccessPage() {
  const { route } = useRoute();
  const { access, can, role } = useSession();

  const views = useMemo(() => allowedViews('access', access), [access]);
  const view = activeView(route) ?? views[0]?.id ?? 'sources';

  const isAdmin = !role || role === 'org_admin' || role === 'bu_admin';

  const [connectWizardNonce, setConnectWizardNonce] = useState(0);
  const [createWorkloadOpen, setCreateWorkloadOpen] = useState(false);
  const [createTokenOpen, setCreateTokenOpen] = useState(false);
  const [launchReviewOpen, setLaunchReviewOpen] = useState(false);

  let primaryAction: React.ReactNode = null;
  if (view === 'sources' && can.canManageIdentityAndSync) {
    primaryAction = (
      <button
        type="button"
        id="btn-hero-connect-idp"
        data-testid="btn-hero-connect-idp"
        onClick={() => setConnectWizardNonce((n) => n + 1)}
        className="ledger-btn-primary"
      >
        Connect sign-in source
      </button>
    );
  } else if (view === 'workloads' && isAdmin) {
    primaryAction = (
      <button
        type="button"
        id="btn-create-workload-identity"
        data-testid="btn-create-workload-identity"
        onClick={() => setCreateWorkloadOpen(true)}
        className="ledger-btn-primary"
      >
        Add workload
      </button>
    );
  } else if (view === 'tokens' && isAdmin) {
    primaryAction = (
      <button
        type="button"
        id="btn-mint-admin-token"
        data-testid="btn-mint-admin-token"
        onClick={() => setCreateTokenOpen(true)}
        className="ledger-btn-primary"
      >
        Create API token
      </button>
    );
  } else if (view === 'reviews' && isAdmin) {
    primaryAction = (
      <button
        type="button"
        id="btn-launch-access-review"
        data-testid="btn-launch-access-review"
        onClick={() => setLaunchReviewOpen(true)}
        className="ledger-btn-primary"
      >
        Start access review
      </button>
    );
  }

  return (
    <div className="space-y-6" data-testid="access-page">
      <PageHeader title="Identity and access" actions={primaryAction} />
      <ViewTabs page="access" views={views} active={view} />

      {view === 'roles' ? (
        <AccessRolesView />
      ) : view === 'devices' ? (
        <AccessDevicesView />
      ) : view === 'keys' ? (
        <AccessKeysView />
      ) : view === 'workloads' ? (
        <AccessWorkloadsView
          createOpen={createWorkloadOpen}
          onOpenCreate={() => setCreateWorkloadOpen(true)}
          onCloseCreate={() => setCreateWorkloadOpen(false)}
        />
      ) : view === 'tokens' ? (
        <AccessTokensView
          createOpen={createTokenOpen}
          onOpenCreate={() => setCreateTokenOpen(true)}
          onCloseCreate={() => setCreateTokenOpen(false)}
        />
      ) : view === 'reviews' ? (
        <AccessReviewsView
          launchOpen={launchReviewOpen}
          onOpenLaunch={() => setLaunchReviewOpen(true)}
          onCloseLaunch={() => setLaunchReviewOpen(false)}
        />
      ) : (
        <AccessSignInView connectWizardRequestNonce={connectWizardNonce} />
      )}
    </div>
  );
}
