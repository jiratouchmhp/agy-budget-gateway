import type { ScopeType, SeriesKind, SeriesResponse, UsageTimeRange } from '@agy/shared';
import { requestJson, toQueryString } from './client';

export interface SeriesParams {
  scopeType?: ScopeType;
  scopeId?: string;
  range?: UsageTimeRange;
  /** `YYYY-MM` for a past month. */
  month?: string | null;
  /** Only the people in view, for `spend_by_person`. */
  userIds?: readonly string[];
}

/** Daily and hourly breakdowns for charts. Ask for everything a page draws in one call. */
export function getSeries(
  include: readonly SeriesKind[],
  { userIds, ...params }: SeriesParams = {},
  signal?: AbortSignal,
): Promise<SeriesResponse> {
  const query = toQueryString({
    include: include.join(','),
    ...params,
    userIds: userIds?.length ? userIds.join(',') : undefined,
  });
  return requestJson<SeriesResponse>(`/api/v1/analytics/series${query}`, { signal });
}
