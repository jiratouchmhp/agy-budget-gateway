import { useCallback, useEffect, useRef, useState } from 'react';

export interface Request<T> {
  /** The last answer. It stays while the next one is loading. */
  data: T | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/**
 * Loads something once for every `key`. A `null` key waits. When the key changes the running request is
 * cancelled, and the old answer stays on screen until the new one is there.
 */
export function useRequest<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>): Request<T> {
  const [state, setState] = useState<{ data: T | null; error: string | null; done: string | null }>({ data: null, error: null, done: null });
  const [round, setRound] = useState(0);
  const latest = useRef(load);
  latest.current = load;
  const want = key === null ? null : `${round}|${key}`;

  useEffect(() => {
    if (want === null) return;
    const controller = new AbortController();
    latest
      .current(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setState({ data, error: null, done: want });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const error = err instanceof Error ? err.message : 'The server did not answer.';
        setState((s) => ({ data: s.data, error, done: want }));
      });
    return () => controller.abort();
  }, [want]);

  const reload = useCallback(() => setRound((n) => n + 1), []);
  const loading = want !== null && state.done !== want;
  return { data: state.data, loading, error: loading ? null : state.error, reload };
}
