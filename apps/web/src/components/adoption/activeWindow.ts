import type { ScopeType, UsageTimeRange } from '@agy/shared';
import { requestJson, toQueryString, type ExtendedTokenUsageAnalyticsResponse } from '../../api/client';

export interface ActiveWindow {
  activeUsers: number;
  people: number;
  pct: number;
}

/** How many people were active in the last days, counting today. */
export async function getActiveWindow(scopeType: ScopeType, scopeId: string, days: 7 | 28, signal: AbortSignal): Promise<ActiveWindow | null> {
  const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
  const query = toQueryString({
    scopeType,
    scopeId,
    range: (days === 7 ? '7d' : 'custom') satisfies UsageTimeRange,
    from: days === 7 ? undefined : day(days - 1),
    to: days === 7 ? undefined : day(0),
    childPageSize: 1,
  });
  const { adoption } = await requestJson<ExtendedTokenUsageAnalyticsResponse>(`/api/v1/analytics/usage${query}`, { signal });
  return adoption && adoption.provisionedUsersCount > 0
    ? { activeUsers: adoption.activeUsersCount, people: adoption.provisionedUsersCount, pct: adoption.adoptionRatePct }
    : null;
}
