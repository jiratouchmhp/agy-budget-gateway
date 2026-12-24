import type { HomeSummaryResponse, ScopeType } from '@agy/shared';
import { requestJson, toQueryString } from './client';

/** The month at a glance for one unit, team or person. Without a scope, the widest one the person may see. */
export function getHomeSummary(
  params: { scopeType?: ScopeType; scopeId?: string; month?: string } = {},
  signal?: AbortSignal,
): Promise<HomeSummaryResponse> {
  return requestJson<HomeSummaryResponse>(`/api/v1/home${toQueryString({ ...params })}`, { signal });
}
