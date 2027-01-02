import { useEffect, useMemo, useRef, useState } from 'react';
import type { ModelCatalogEntry } from '@agy/shared';
import { getModels } from '../api/client';
import { AuditAlertsView } from '../components/audit/AuditAlertsView';
import { AuditChangesView } from '../components/audit/AuditChangesView';
import { AuditSecurityView } from '../components/audit/AuditSecurityView';
import { LoadError, ViewTabs } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { useRoute } from '../router';
import { allowedViews, resolveActiveView } from '../routes';
import { useSession } from '../session';

export function AuditPage() {
  const { route } = useRoute();
  const { access, tree, treeError, reloadTree } = useSession();

  const views = useMemo(() => allowedViews('audit', access), [access]);
  const view = resolveActiveView(route, views, 'alerts');

  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const modelsFetchedRef = useRef(false);

  // Fetch model catalog once so model names display cleanly instead of raw IDs.
  // Latch only after success so React StrictMode double-mounts and transient errors still retry.
  useEffect(() => {
    if (view !== 'security' && view !== 'alerts') return;
    if (modelsFetchedRef.current) return;
    const ctrl = new AbortController();
    getModels({ signal: ctrl.signal })
      .then((list) => {
        if (ctrl.signal.aborted) return;
        modelsFetchedRef.current = true;
        setModels(list);
      })
      .catch(() => {
        // Fallback formatter handles missing catalog gracefully.
      });
    return () => {
      ctrl.abort();
    };
  }, [view]);

  return (
    <div className="space-y-[18px]" data-testid="audit-page">
      <PageBar title="Audit log" />
      <ViewTabs page="audit" views={views} active={view} />
      {treeError && !tree ? (
        <LoadError
          what="Organization units"
          detail={treeError}
          onRetry={() => void reloadTree()}
        />
      ) : null}

      {view === 'alerts' ? (
        <AuditAlertsView models={models} />
      ) : view === 'changes' ? (
        <AuditChangesView />
      ) : view === 'security' ? (
        <AuditSecurityView models={models} />
      ) : null}
    </div>
  );
}
