import type {
  BudgetLimitsResponse,
  DeveloperAllowanceDefaultsResponse,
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
