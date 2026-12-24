import { useCallback, useEffect, useRef, useState } from 'react';

export interface Loaded<T> {
  /** The last good answer for this key. It stays while it is read again. */
  data: T | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/**
 * Reads something whenever `key` changes. A `null` key means "not yet". With `keepOld` the answer for the key before
 * stays on screen until the new one is there.
 */
export function useLoad<T>(
  key: string | null,
  read: (signal: AbortSignal) => Promise<T>,
  failed: string,
  keepOld = false,
): Loaded<T> {
  const [state, setState] = useState<{ key: string | null; data: T | null; loading: boolean; error: string | null }>({
    key: null,
    data: null,
    loading: true,
    error: null,
  });
  const [round, setRound] = useState(0);
  const reader = useRef(read);
  reader.current = read;

  useEffect(() => {
    if (key === null) return;
    const ctrl = new AbortController();
    setState((s) => ({ ...s, loading: true, error: null }));
    reader.current(ctrl.signal).then(
      (data) => {
        if (!ctrl.signal.aborted) setState({ key, data, loading: false, error: null });
      },
      (err: unknown) => {
        if (!ctrl.signal.aborted) setState({ key, data: null, loading: false, error: err instanceof Error ? err.message : failed });
      },
    );
    return () => ctrl.abort();
  }, [key, round, failed]);

  const mine = keepOld || state.key === key;
  return {
    data: mine ? state.data : null,
    loading: state.loading || !mine,
    error: mine ? state.error : null,
    reload: useCallback(() => setRound((n) => n + 1), []),
  };
}
