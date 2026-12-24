import { useCallback, useEffect, useRef, useState } from 'react';
import type { SeriesKind, SeriesResponse } from '@agy/shared';
import { getSeries } from '../../api/series';
import { useRoute } from '../../router';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';

/** What is typed in a search box, and the address a moment later. */
export function useAddressSearch(): readonly [text: string, change: (next: string) => void] {
  const { route, setParams } = useRoute();
  const inAddress = route.params.q ?? '';
  const [text, setText] = useState(inAddress);
  const timer = useRef<number | null>(null);

  useEffect(() => setText(inAddress), [inAddress]);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const change = useCallback(
    (next: string) => {
      setText(next);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setParams({ q: next.trim() || undefined }, { replace: true }), 220);
    },
    [setParams],
  );
  return [text, change];
}

export interface SeriesState {
  data: SeriesResponse | null;
  error: string | null;
  retry: () => void;
}

/** Breakdowns for the charts of one view. Pass an empty list to wait. */
export function useSeries(
  include: readonly SeriesKind[],
  scope: SelectedScope,
  period: SelectedPeriod,
  userIds?: readonly string[],
): SeriesState {
  const [state, setState] = useState<{ key: string; data: SeriesResponse | null; error: string | null }>({
    key: '',
    data: null,
    error: null,
  });
  const [attempt, setAttempt] = useState(0);
  const kinds = include.join(',');
  const people = userIds?.join(',') ?? '';
  const { scopeType, scopeId } = scope;
  const { range, month } = period;
  const key = [kinds, scopeType, scopeId, month ?? range, people].join('|');

  useEffect(() => {
    if (!kinds) return;
    const controller = new AbortController();
    getSeries(
      kinds.split(',') as SeriesKind[],
      { scopeType, scopeId, range: month ? undefined : range, month, userIds: people ? people.split(',') : undefined },
      controller.signal,
    )
      .then((data) => {
        if (!controller.signal.aborted) setState({ key, data, error: null });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setState({ key, data: null, error: err instanceof Error ? err.message : 'Please try again.' });
      });
    return () => controller.abort();
  }, [key, kinds, scopeType, scopeId, range, month, people, attempt]);

  const current = kinds !== '' && state.key === key;
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    retry: () => {
      setState({ key: '', data: null, error: null });
      setAttempt((n) => n + 1);
    },
  };
}
