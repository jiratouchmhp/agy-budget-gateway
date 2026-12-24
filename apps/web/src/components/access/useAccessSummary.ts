import { useCallback, useEffect, useState } from 'react';
import type { AccessSummary } from '@agy/shared';
import { getSeries } from '../../api/series';

export interface AccessSummaryState {
  /** `null` until it is read, or when it could not be read. */
  data: AccessSummary | null;
  error: string | null;
  reload: () => void;
}

/** People per role, laptops and key expiry for the charts on this page. */
export function useAccessSummary(): AccessSummaryState {
  const [data, setData] = useState<AccessSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const stop = new AbortController();
    setError(null);
    getSeries(['access_summary'], {}, stop.signal)
      .then((res) => {
        if (res.accessSummary) setData(res.accessSummary);
        else setError('Try again in a moment.');
      })
      .catch((err) => {
        if (!stop.signal.aborted) setError(err instanceof Error ? err.message : 'Try again in a moment.');
      });
    return () => stop.abort();
  }, [tick]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, reload };
}
