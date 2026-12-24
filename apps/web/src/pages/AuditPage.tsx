import { useEffect, useMemo, useRef, useState } from 'react';
import type { ModelCatalogEntry } from '@agy/shared';
import { getModels } from '../api/client';
import { AuditAlertsView } from '../components/audit/AuditAlertsView';
import { AuditChangesView } from '../components/audit/AuditChangesView';
import { AuditRequestsView } from '../components/audit/AuditRequestsView';
import { AuditSecurityView } from '../components/audit/AuditSecurityView';
import { ViewTabs } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { useRoute } from '../router';
import { allowedViews, resolveActiveView } from '../routes';
import { useSession } from '../session';

export function AuditPage() {
  const { route } = useRoute();
  const { access } = useSession();

  const views = useMemo(() => allowedViews('audit', access), [access]);
  const view = resolveActiveView(route, views, 'alerts');

  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const modelsFetchedRef = useRef(false);

  // Fetch model catalog once so model names display cleanly instead of raw IDs.
  useEffect(() => {
    if (view !== 'security' && view !== 'alerts') return;
    if (modelsFetchedRef.current) return;
    modelsFetchedRef.current = true;
    let active = true;
    getModels()
      .then((list) => {
        if (active) setModels(list);
      })
      .catch(() => {
        // Fallback formatter handles missing catalog gracefully.
      });
    return () => {
      active = false;
    };
  }, [view]);

  return (
    <div className="space-y-5" data-testid="audit-page">
      <PageBar title="Audit log" />
      <ViewTabs page="audit" views={views} active={view} />

      {view === 'alerts' ? (
        <AuditAlertsView models={models} />
      ) : view === 'requests' ? (
        <AuditRequestsView />
      ) : view === 'changes' ? (
        <AuditChangesView />
      ) : view === 'security' ? (
        <AuditSecurityView models={models} />
      ) : null}
    </div>
  );
}
