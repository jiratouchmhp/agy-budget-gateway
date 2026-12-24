import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { OpsSettings } from '@agy/shared';
import { ApiError, getOpsSettings, updateOpsSettings } from '../../api/client';
import { useSession } from '../../session';
import { setActiveDisplayCurrency } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { useUnsavedChangesGuard } from './SettingsShared';

type Fields = Record<string, string | boolean>;
export type SettingsPatch = Parameters<typeof updateOpsSettings>[0];

interface Memory {
  owner: string | null;
  settings: OpsSettings | null;
  /** What someone changed and has not saved, by card and field. Fields they did not touch follow the server. */
  drafts: Record<string, Fields>;
  /** Cards open for editing, the last opened one at the end. */
  open: string[];
}

/** The page is mounted again for every tab. This keeps what was typed until it is saved, cancelled or reloaded. */
let memory: Memory = { owner: null, settings: null, drafts: {}, open: [] };

interface SettingsStore extends Memory {
  settings: OpsSettings;
  canEdit: boolean;
  setDraft: (card: string, fields: Fields) => void;
  setOpen: (card: string, open: boolean) => void;
  /** Sends only the given fields. The server keeps all others. */
  save: (patch: SettingsPatch) => Promise<OpsSettings>;
  reload: () => Promise<void>;
}

const Context = createContext<SettingsStore | null>(null);

export function useSettings(): SettingsStore {
  const value = useContext(Context);
  if (!value) throw new Error('useSettings must be used inside the settings page');
  return value;
}

/** Loads the settings and holds the unsaved changes of all five tabs. */
export function useSettingsSource(canEdit: boolean) {
  const { userId, refresh } = useSession();
  const [state, setState] = useState<Memory>(() => {
    if (memory.owner !== userId || !canEdit) memory = { owner: userId, settings: null, drafts: {}, open: [] };
    return memory;
  });
  const [error, setError] = useState<string | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const change = useCallback((next: (now: Memory) => Memory) => {
    memory = next(memory);
    setState(memory);
  }, []);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const settings = await getOpsSettings();
      change((now) => ({ ...now, settings }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Settings could not be loaded.');
    }
  }, [change]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // One after the other: each save carries the version the one before it returned.
  const save = useCallback(
    async (patch: SettingsPatch) => {
      const run = queue.current.then(async () => {
        const settings = await updateOpsSettings({ ...patch, expectedUpdatedAt: memory.settings?.updatedAt });
        change((now) => ({ ...now, settings }));
        return settings;
      });
      queue.current = run.catch(() => undefined);
      const settings = await run;
      setActiveDisplayCurrency(settings.displayCurrency, settings.exchangeRateToUsd);
      void refresh();
      return settings;
    },
    [change, refresh],
  );

  const setDraft = useCallback(
    (card: string, fields: Fields) =>
      change((now) => {
        const drafts = { ...now.drafts, [card]: fields };
        if (Object.keys(fields).length === 0) delete drafts[card];
        return { ...now, drafts };
      }),
    [change],
  );

  const setOpen = useCallback(
    (card: string, open: boolean) =>
      change((now) => ({ ...now, open: [...now.open.filter((c) => c !== card), ...(open ? [card] : [])] })),
    [change],
  );

  const unsaved = Object.keys(state.drafts).length;
  useUnsavedChangesGuard(canEdit && unsaved > 0);

  const store = useMemo(
    () => (state.settings ? { ...state, settings: state.settings, canEdit, setDraft, setOpen, save, reload } : null),
    [state, canEdit, setDraft, setOpen, save, reload],
  );
  return { store, error, reload, unsaved };
}

export function SettingsProvider({ store, children }: { store: SettingsStore; children: ReactNode }) {
  return <Context.Provider value={store}>{children}</Context.Provider>;
}

const same = (a: string | boolean, b: string | boolean) =>
  typeof a === 'string' && typeof b === 'string' ? a.trim() === b.trim() : a === b;

/** One card's form: the saved values with this person's changes on top. */
export function useSettingsCard<T extends object>(id: string, saved: T) {
  const { canEdit, drafts, open, setDraft, setOpen, save, reload } = useSettings();
  const { pushToast } = useToast();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savedFields = saved as Fields;
  const draft = drafts[id];
  const changed = Object.keys(draft ?? {}).filter((key) => key in savedFields && !same(draft[key], savedFields[key]));

  function set(patch: Partial<T>) {
    if (!canEdit) return;
    setError(null);
    const next: Fields = { ...draft };
    for (const [key, value] of Object.entries(patch as Fields)) {
      if (value === savedFields[key]) delete next[key];
      else next[key] = value;
    }
    setDraft(id, next);
  }

  function cancel() {
    setDraft(id, {});
    setOpen(id, false);
    setError(null);
  }

  /** `patch` returns what to send, or throws an `Invalid` with the reason to show. */
  async function submit(patch: () => SettingsPatch, done: string) {
    if (!canEdit || saving) return;
    setSaving(true);
    setError(null);
    try {
      await save(patch());
      cancel();
      pushToast({ variant: 'success', title: done });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'STALE_SETTINGS')) {
        await reload();
        setError('Someone else changed the settings. The latest values are loaded and your changes are still here. Check them and save again.');
      } else {
        setError(reasonOf(err));
      }
    } finally {
      setSaving(false);
    }
  }

  return {
    id,
    canEdit,
    value: { ...savedFields, ...draft } as T,
    set,
    dirty: canEdit && changed.length > 0,
    editing: canEdit && open.includes(id),
    /** The last card opened carries the page's primary button. */
    leading: open.at(-1) === id,
    edit: () => setOpen(id, true),
    cancel,
    submit,
    saving,
    error,
  };
}

export type SettingsCardState = Omit<ReturnType<typeof useSettingsCard<object>>, 'value' | 'set'>;

/** A value that cannot be saved. The message is shown in the card. */
export class Invalid extends Error {}

/** An optional web address: `null` when empty. */
export function httpsAddress(text: string): string | null {
  const address = text.trim();
  if (!address) return null;
  if (!/^https:\/\//i.test(address) || !URL.canParse(address)) throw new Invalid('Enter a full address that starts with https://.');
  return address;
}

/** The server's reason for one field says more than its general message. */
function reasonOf(err: unknown): string {
  const fields = err instanceof ApiError ? (err.details as { fieldErrors?: Record<string, string[]> } | null | undefined)?.fieldErrors : undefined;
  const reasons = Object.values(fields ?? {}).flat().filter((r) => r && r !== 'Invalid input');
  if (reasons.length > 0) return `${reasons.join('. ')}.`;
  if (fields) return 'The server did not accept this value. Check it and try again.';
  return err instanceof Error ? err.message : 'The settings could not be saved.';
}
