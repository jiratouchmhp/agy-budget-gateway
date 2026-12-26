import { useCallback, useEffect, useRef, useState } from 'react';
import type { OpsSettings } from '@agy/shared';
import { ApiError, updateOpsSettings } from '../../api/client';
import { useUnsavedChangesGuard } from '../settings/SettingsShared';
import { useToast } from '../ToastProvider';

/** What every card on Guardrails gets. */
export interface GuardrailCardProps {
  settings: OpsSettings;
  canEdit: boolean;
  onSaved: (next: OpsSettings) => void;
  /** Loads everything again after somebody else changed a setting. */
  onStale: () => Promise<void>;
}

type Patch = Omit<Parameters<typeof updateOpsSettings>[0], 'expectedUpdatedAt'>;

/** The values a card is editing. Saving another card does not touch them. */
export function useDraft<T extends object>(saved: T, canEdit: boolean) {
  const key = JSON.stringify(saved);
  const [draft, setDraft] = useState(saved);
  const latest = useRef(saved);
  latest.current = saved;
  useEffect(() => setDraft(latest.current), [key]);
  const dirty = JSON.stringify(draft) !== key;
  useUnsavedChangesGuard(canEdit && dirty);
  return {
    draft,
    dirty,
    set: useCallback((change: Partial<T>) => setDraft((d) => ({ ...d, ...change })), []),
    discard: useCallback(() => setDraft(latest.current), []),
  };
}

/** Runs one save: shows progress, says how it went, and reloads when the settings changed elsewhere. */
export function useSave(onStale: () => Promise<void>) {
  const { pushToast } = useToast();
  const [saving, setSaving] = useState(false);
  const run = useCallback(
    async (work: () => Promise<{ title: string; description?: string }>, failed: string) => {
      setSaving(true);
      try {
        pushToast({ variant: 'success', ...(await work()) });
      } catch (err) {
        if (err instanceof ApiError && (err.status === 409 || err.code === 'STALE_SETTINGS')) {
          pushToast({
            variant: 'warning',
            title: 'Settings updated by another admin',
            description: 'Reloaded the latest saved values to avoid overwriting recent changes.',
          });
          await onStale();
        } else {
          pushToast({ variant: 'error', title: failed, description: err instanceof Error ? err.message : 'Save failed.' });
        }
      } finally {
        setSaving(false);
      }
    },
    [onStale, pushToast],
  );
  return { saving, run };
}

export function saveSettings(settings: OpsSettings, patch: Patch): Promise<OpsSettings> {
  return updateOpsSettings({ ...patch, expectedUpdatedAt: settings.updatedAt });
}
