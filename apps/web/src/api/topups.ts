import type {
  BudgetPolicy,
  CreateTopUpInput,
  DecideTopUpInput,
  EmergencyTopUpInput,
  TopUpRequest,
} from '@agy/shared';
import {
  cancelOrRevokeTopUp,
  requestJson,
  type CancelOrRevokeTopUpResponse,
} from './client';

export type { CancelOrRevokeTopUpResponse };

export type CreateTopUpRequestInput = CreateTopUpInput & {
  /** Optional `YYYY-MM-DD` end date (in org timezone) or ISO-8601 datetime with offset. */
  expiresAt?: string | null;
};

export type EmergencyTopUpRequestInput = EmergencyTopUpInput & {
  /** Optional `YYYY-MM-DD` end date (in org timezone) or ISO-8601 datetime with offset. */
  expiresAt?: string | null;
};

export type DecideTopUpRequestInput = DecideTopUpInput & {
  /** Optional expiry override when approving (`YYYY-MM-DD` or ISO-8601 datetime with offset). */
  expiresAt?: string | null;
};

export interface MonthlyCeilingChange {
  previousMonthlyUsdLimit: number;
  newMonthlyUsdLimit: number;
}

export type DecideTopUpResult = TopUpRequest & {
  monthlyCeilingChange?: MonthlyCeilingChange;
};

export function createTopUpRequest(input: CreateTopUpRequestInput): Promise<TopUpRequest> {
  return requestJson<TopUpRequest>('/api/v1/topups', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function decideTopUpRequest(
  requestId: string,
  input: DecideTopUpRequestInput,
): Promise<DecideTopUpResult> {
  const res = await requestJson<
    { topup?: TopUpRequest; monthlyCeilingChange?: MonthlyCeilingChange } & TopUpRequest
  >(
    `/api/v1/topups/${encodeURIComponent(requestId)}/decide`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  const base = res.topup ?? res;
  return res.monthlyCeilingChange
    ? { ...base, monthlyCeilingChange: res.monthlyCeilingChange }
    : base;
}

export function applyInstantTopUp(input: EmergencyTopUpRequestInput): Promise<{
  policy?: BudgetPolicy;
  topup?: TopUpRequest;
  message?: string;
}> {
  return requestJson('/api/v1/topups/emergency', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** Withdraws a pending request (for the requester or an admin) or revokes an active grant. */
export function withdrawTopUpRequest(
  requestId: string,
  reason?: string,
): Promise<CancelOrRevokeTopUpResponse> {
  return cancelOrRevokeTopUp(requestId, reason);
}
