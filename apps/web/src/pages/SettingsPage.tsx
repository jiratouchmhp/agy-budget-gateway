import { useCallback, useMemo } from 'react';
import { SettingsDataView } from '../components/settings/SettingsDataView';
import { SettingsDistributionView } from '../components/settings/SettingsDistributionView';
import { SettingsGeneralView } from '../components/settings/SettingsGeneralView';
import { SettingsNotificationsView } from '../components/settings/SettingsNotificationsView';
import { ReadOnlyNotice } from '../components/settings/SettingsShared';
import { SettingsWorkstationsView } from '../components/settings/SettingsWorkstationsView';
import { SettingsProvider, useSettingsSource } from '../components/settings/settingsStore';
import { Grid } from '../components/ui/Card';
import { Chip } from '../components/ui/Chip';
import { LoadError, Skeleton, ViewTabs } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { useRoute } from '../router';
import { allowedViews, resolveActiveView } from '../routes';
import { useSession } from '../session';

export function SettingsPage() {
  const { route } = useRoute();
  const { access, can, capabilities, refresh, reloadTree } = useSession();
  const views = useMemo(() => allowedViews('settings', access), [access]);
  const view = resolveActiveView(route, views, 'general');
  const canEdit = can.canManageSettingsAndGuardrails || capabilities.authMode === 'dev_open';
  const { store, error, reload, unsaved } = useSettingsSource(canEdit);

  const afterImport = useCallback(async () => {
    await Promise.all([reload(), reloadTree(), refresh()]);
  }, [reload, reloadTree, refresh]);

  return (
    <div className="space-y-[18px]" data-testid="ops-settings-page">
      <PageBar
        title="Settings"
        scope="none"
        note={unsaved > 0 ? <Chip tone="warn">{unsaved === 1 ? '1 unsaved section' : `${unsaved} unsaved sections`}</Chip> : null}
      />
      <ViewTabs page="settings" views={views} active={view} />

      {canEdit ? null : (
        <ReadOnlyNotice
          message={
            view === 'distribution'
              ? 'Read-only view. You can inspect these settings and download managed device bundles for your business unit.'
              : 'Read-only view. Organization admins can change these settings.'
          }
        />
      )}

      {store ? (
        <SettingsProvider store={store}>
          {view === 'notifications' ? (
            <SettingsNotificationsView />
          ) : view === 'workstations' ? (
            <SettingsWorkstationsView />
          ) : view === 'distribution' ? (
            <SettingsDistributionView />
          ) : view === 'data' ? (
            <SettingsDataView />
          ) : (
            <SettingsGeneralView onImported={afterImport} />
          )}
        </SettingsProvider>
      ) : error ? (
        <LoadError what="Settings" detail={error} onRetry={() => void reload()} />
      ) : (
        <Grid>
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} data-span="4" className="[--span:4]">
              <Skeleton className="h-[163px] w-full rounded-2xl" />
            </div>
          ))}
        </Grid>
      )}
    </div>
  );
}
