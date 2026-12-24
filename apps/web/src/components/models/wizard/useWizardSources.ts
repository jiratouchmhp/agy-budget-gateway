import { useCallback, useState } from 'react';
import type {
  ModelGardenDedicatedEndpoint,
  ModelGardenPreset,
  ModelOnboardingReadinessResponse,
  ProviderCredential,
} from '@agy/shared';
import { discoverModelGarden, getModelOnboardingReadiness, getProviderCredentials } from '../../../api/client';
import { pluralize } from '../../../utils/format';
import { useToast } from '../../ToastProvider';
import type { SetForm } from './types';

/** What the wizard loads: whether the gateway is ready, the models Vertex AI offers, and saved provider keys. */
export function useWizardSources(setForm: SetForm) {
  const { pushToast } = useToast();

  const [readiness, setReadiness] = useState<ModelOnboardingReadinessResponse | null>(null);
  const [loadingReadiness, setLoadingReadiness] = useState(false);

  const [presets, setPresets] = useState<ModelGardenPreset[]>([]);
  const [endpoints, setEndpoints] = useState<ModelGardenDedicatedEndpoint[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [discoveryStatus, setDiscoveryStatus] = useState<'live' | 'presets_only' | null>(null);
  const [discoveryMessage, setDiscoveryMessage] = useState<string | null>(null);

  const [credentials, setCredentials] = useState<ProviderCredential[]>([]);
  const [keysAllowed, setKeysAllowed] = useState(false);
  const [loadingCredentials, setLoadingCredentials] = useState(false);

  const loadReadiness = useCallback(async () => {
    setLoadingReadiness(true);
    try {
      const res = await getModelOnboardingReadiness();
      setReadiness(res);
      setKeysAllowed(res.allowManagedVaultApiKeys);
      setForm((form) => ({ vertexProject: form.vertexProject || res.defaultGcpProjectId || '' }));
    } catch {
      // The wizard works without it; the strip says that the state is unknown.
    } finally {
      setLoadingReadiness(false);
    }
  }, [setForm]);

  const loadCredentials = useCallback(async () => {
    setLoadingCredentials(true);
    try {
      const res = await getProviderCredentials();
      setCredentials(res.credentials.filter((c) => c.storageMode !== 'gcp_adc_keyless'));
      setKeysAllowed(res.allowManagedVaultApiKeys);
    } catch {
      // A key can still be added by hand.
    } finally {
      setLoadingCredentials(false);
    }
  }, []);

  const discover = useCallback(
    async (project: string, location: string, notify = false, refresh = false) => {
      setDiscovering(true);
      try {
        const res = await discoverModelGarden({
          projectId: project.trim() || undefined,
          location: location.trim() || undefined,
          refresh: refresh || undefined,
        });
        setPresets(res.presets);
        setEndpoints(res.dedicatedEndpoints);
        setDiscoveryStatus(res.liveDiscoveryStatus);
        setDiscoveryMessage(res.liveDiscoveryMessage);
        if (res.projectId) setForm((form) => ({ vertexProject: form.vertexProject || res.projectId || '' }));
        if (notify) {
          const live = res.liveDiscoveryStatus === 'live';
          pushToast({
            variant: live ? 'success' : 'info',
            title: live ? 'List updated from Vertex AI' : 'Showing the built-in list',
            description:
              res.liveDiscoveryMessage ??
              `${pluralize(res.presets.length, 'model')} and ${pluralize(res.dedicatedEndpoints.length, 'endpoint')} found.`,
          });
        }
      } catch (err) {
        if (notify) {
          pushToast({
            variant: 'error',
            title: 'Could not reach Vertex AI',
            description: err instanceof Error ? err.message : 'The list of models could not be loaded.',
          });
        }
      } finally {
        setDiscovering(false);
      }
    },
    [pushToast, setForm],
  );

  return {
    readiness,
    loadingReadiness,
    loadReadiness,
    presets,
    endpoints,
    discovering,
    discoveryStatus,
    discoveryMessage,
    discover,
    credentials,
    keysAllowed,
    loadingCredentials,
    loadCredentials,
  };
}

export type WizardSources = ReturnType<typeof useWizardSources>;
