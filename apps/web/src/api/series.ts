import type {
  ModelProvider,
  ScopeType,
  SeriesKind,
  SeriesResponse,
  TelemetrySourceId,
  UsageTimeRange,
} from '@agy/shared';
import { requestJson, toQueryString } from './client';

export interface SeriesParams {
  scopeType?: ScopeType;
  scopeId?: string;
  range?: UsageTimeRange;
  /** `YYYY-MM` for a past month. */
  month?: string | null;
  /** `YYYY-MM-DD` start date for a custom range. */
  from?: string | null;
  /** `YYYY-MM-DD` end date for a custom range. */
  to?: string | null;
  /** Telemetry source filter (`all` | `custom_logs` | `litellm` | `antigravity_direct`). */
  source?: TelemetrySourceId;
  /** Model provider filter (`all` or provider slug). */
  provider?: 'all' | ModelProvider | string;
  /** Specific model ID filter. */
  modelId?: string;
  /** Client app/surface filter. */
  clientSurface?: string;
  /** Repository slug attribution filter. */
  repoSlug?: string;
  /** Project tag attribution filter. */
  projectTag?: string;
  /** Workflow type attribution filter. */
  workflowType?: string;
  /** Only the people in view, for `spend_by_person`. */
  userIds?: readonly string[];
}

function cleanFilterValue(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'all') return undefined;
  return trimmed;
}

/** Daily and hourly breakdowns for charts. Ask for everything a page draws in one call. */
export function getSeries(
  include: readonly SeriesKind[],
  {
    userIds,
    source,
    provider,
    modelId,
    clientSurface,
    repoSlug,
    projectTag,
    workflowType,
    ...params
  }: SeriesParams = {},
  signal?: AbortSignal,
): Promise<SeriesResponse> {
  const query = toQueryString({
    include: include.join(','),
    ...params,
    source: source && source !== 'all' ? source : undefined,
    provider: cleanFilterValue(provider),
    modelId: cleanFilterValue(modelId),
    clientSurface: cleanFilterValue(clientSurface),
    repoSlug: cleanFilterValue(repoSlug),
    projectTag: cleanFilterValue(projectTag),
    workflowType: cleanFilterValue(workflowType),
    userIds: userIds?.length ? userIds.join(',') : undefined,
  });
  return requestJson<SeriesResponse>(`/api/v1/analytics/series${query}`, { signal });
}
