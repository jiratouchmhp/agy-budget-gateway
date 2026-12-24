import type { BudgetLimitsResponse, UpdateBudgetLimitsInput, UpdateBudgetLimitsResponse } from '@agy/shared';
import { requestJson } from './client';

/** The limits every budget follows, and how much of their cap people have used. */
export function getBudgetLimits(signal?: AbortSignal): Promise<BudgetLimitsResponse> {
  return requestJson<BudgetLimitsResponse>('/api/v1/budgets/limits', { signal });
}

export function updateBudgetLimits(input: UpdateBudgetLimitsInput): Promise<UpdateBudgetLimitsResponse> {
  return requestJson<UpdateBudgetLimitsResponse>('/api/v1/budgets/limits', { method: 'PUT', body: JSON.stringify(input) });
}
