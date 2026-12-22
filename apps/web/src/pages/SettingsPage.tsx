import { useCallback, useEffect, useMemo, useState } from 'react';
import type { OpsSettings } from '@agy/shared';
import { getOpsSettings } from '../api/client';
import { SettingsDataView } from '../components/settings/SettingsDataView';
import { SettingsDistributionView } from '../components/settings/SettingsDistributionView';
import { SettingsGeneralView } from '../components/settings/SettingsGeneralView';
import { SettingsNotificationsView } from '../components/settings/SettingsNotificationsView';
import { ReadOnlyNotice } from '../components/settings/SettingsShared';
import { SettingsWorkstationsView } from '../components/settings/SettingsWorkstationsView';
import { LoadError, PageHeader, Skeleton, ViewTabs } from '../components/ui/Page';
import { useRoute } from '../router';
import { activeView, allowedViews } from '../routes';
import { useSession } from '../session';
import { setActiveDisplayCurrency } from '../utils/format';

const VIEW_LEDE: Record<string, string> = {
  general: 'Organization time zone, billing cycle, display currency, default caps, and backups.',
  notifications: 'Where budget alerts and delivery notifications go.',
  workstations: 'How developer workstations connect, token lifetimes, and legacy key posture.',
  distribution: 'Which installation options appear in My usage and managed deployment kits.',
  data: 'Connected usage and billing tables, and how long prompt audit logs are kept.',
};

export function SettingsPage() {
  const { route } = useRoute();
  const { access, can, capabilities, refresh, reloadTree } = useSession();

  const view = activeView(route) ?? 'general';
  const views = useMemo(() => allowedViews('settings', access), [access]);
  const canEdit = can.canManageSettingsAndGuardrails || capabilities.authMode === 'dev_open';

  const [settings, setSettings] = useState<OpsSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const s = await getOpsSettings();
      setSettings(s);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Settings could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const handleSaved = useCallback(
    async (updated: OpsSettings) => {
      setSettings(updated);
      setActiveDisplayCurrency(updated.displayCurrency, updated.exchangeRateToUsd);
      await refresh();
    },
    [refresh],
  );

  const handleImported = useCallback(async () => {
    await Promise.all([loadSettings(), reloadTree(), refresh()]);
  }, [loadSettings, reloadTree, refresh]);

  return (
    <div className="space-y-6" data-testid="ops-settings-page">
      <PageHeader title="Settings" lede={VIEW_LEDE[view] ?? VIEW_LEDE.general} />
      <ViewTabs page="settings" views={views} active={view} />

      {!canEdit ? (
        <ReadOnlyNotice
          message={
            view === 'distribution'
              ? 'Read-only settings. You can still preview and download managed deployment kits for your unit below.'
              : 'Read-only view. Organization administrators can change these settings.'
          }
        />
      ) : null}

      {loading && !settings ? (
        <div className="space-y-6 pt-2">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : error && !settings ? (
        <LoadError what="Settings" detail={error} onRetry={() => void loadSettings()} />
      ) : settings ? (
        view === 'notifications' ? (
          <SettingsNotificationsView
            settings={settings}
            canEdit={canEdit}
            onSaved={handleSaved}
            onReload={loadSettings}
          />
        ) : view === 'workstations' ? (
          <SettingsWorkstationsView
            settings={settings}
            canEdit={canEdit}
            onSaved={handleSaved}
            onReload={loadSettings}
          />
        ) : view === 'distribution' ? (
          <SettingsDistributionView
            settings={settings}
            canEdit={canEdit}
            onSaved={handleSaved}
            onReload={loadSettings}
          />
        ) : view === 'data' ? (
          <SettingsDataView
            settings={settings}
            canEdit={canEdit}
            onSaved={handleSaved}
            onReload={loadSettings}
          />
        ) : (
          <SettingsGeneralView
            settings={settings}
            canEdit={canEdit}
            onSaved={handleSaved}
            onReload={loadSettings}
            onImported={handleImported}
          />
        )
      ) : null}
    </div>
  );
}
