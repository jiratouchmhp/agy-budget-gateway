import type {
  BudgetLimitsResponse,
  DeveloperAllowanceDefaultsResponse,
  LiveCapStatusResponse,
  ScopeType,
  UpdateBudgetLimitsInput,
  UpdateBudgetLimitsResponse,
  UpdateDeveloperAllowanceDefaultsInput,
  UpdateDeveloperAllowanceDefaultsResponse,
} from '@agy/shared';
import { requestJson } from './client';

/** The limits every budget follows, and how much of their cap people have used. */
export function getBudgetLimits(signal?: AbortSignal): Promise<BudgetLimitsResponse> {
  return requestJson<BudgetLimitsResponse>('/api/v1/budgets/limits', { signal });
}

export function updateBudgetLimits(input: UpdateBudgetLimitsInput): Promise<UpdateBudgetLimitsResponse> {
  return requestJson<UpdateBudgetLimitsResponse>('/api/v1/budgets/limits', { method: 'PUT', body: JSON.stringify(input) });
}

/** Company-wide cascading per-developer daily and monthly allowance defaults plus scope overrides. */
export function getDeveloperAllowanceDefaults(
  signal?: AbortSignal,
): Promise<DeveloperAllowanceDefaultsResponse> {
  return requestJson<DeveloperAllowanceDefaultsResponse>('/api/v1/budgets/developer-defaults', {
    signal,
  });
}

export function updateDeveloperAllowanceDefaults(
  input: UpdateDeveloperAllowanceDefaultsInput,
): Promise<UpdateDeveloperAllowanceDefaultsResponse> {
  return requestJson<UpdateDeveloperAllowanceDefaultsResponse>('/api/v1/budgets/developer-defaults', {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

export interface LiveCapStatusQuery {
  scopeType?: ScopeType;
  scopeId?: string;
  includeHealthy?: boolean;
  limit?: number;
}

/** Live constrained users, pools, recent gateway block reasons, and pending approval counts. */
export function getLiveCapStatus(
  query: LiveCapStatusQuery = {},
  signal?: AbortSignal,
): Promise<LiveCapStatusResponse> {
  const params = new URLSearchParams();
  if (query.scopeType) params.set('scopeType', query.scopeType);
  if (query.scopeId) params.set('scopeId', query.scopeId);
  if (query.includeHealthy) params.set('includeHealthy', 'true');
  if (typeof query.limit === 'number' && Number.isFinite(query.limit)) {
    params.set('limit', String(query.limit));
  }
  const qs = params.toString();
  return requestJson<LiveCapStatusResponse>(`/api/v1/budgets/cap-status${qs ? `?${qs}` : ''}`, {
    signal,
  });
}
